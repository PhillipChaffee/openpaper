import { tag_names_request } from "../../../target/browser-store/openpaper_browser";
import { PendingLibraryEdit } from "./archive-outbox";
import {
  archiveLibrary,
  hasPendingEdit,
  selection,
  StaleArticleSelection,
} from "./archive-outbox-store";
import type { ArticleSession, LibraryView } from "./article-transport";
import { confirmedScope, type Binding } from "./confirmed";
import { listResourceSnapshot } from "./resources";
import { csrfFor, SessionRejected } from "./session";
import { deliverTag } from "./tag-delivery";
import { assignTagName, readTagNames } from "./tag-names";
import {
  tagChoice,
  tagWitness,
  type PendingTag,
  type TagAction,
  type TagOutcome,
  type TagSelection,
} from "./tag-outbox";

type Displayed = NonNullable<TagSelection["displayed"]>;
type Choice =
  | Readonly<{ kind: "create"; name: string }>
  | Readonly<{ kind: "name"; tag: string; name: string }>
  | Readonly<{ kind: "add"; tag: string }>
  | Readonly<{ kind: "remove"; tag: string; observed: readonly string[] }>;

/** The caller owns the busy state and retires current when the displayed selection changes. */
export type TagSubmission =
  | Readonly<{
      current: () => boolean;
      choice: Readonly<{ kind: "retry"; pending: PendingTag }>;
    }>
  | Readonly<{ current: () => boolean; displayed: Displayed; choice: Choice }>;

type Status = { confirmed: boolean; message: string };
const saved = (message: string): Status => ({ confirmed: true, message });
const stopped = (message: string): Status => ({ confirmed: false, message });
const delayed = " Download again to see the latest library.";
const created = "Tag created. ";
const named = "Tag created and named.";
const addLater = "Add the existing tag to the article.";
const nameLater = "Check the numbered tag, name it if needed, then add it.";
const checkName = "Download again to check its current name.";
const maxNameBytes = 128;
const exampleTag = '["tag:550e8400-e29b-41d4-a716-446655440000"]';

/** Check a label before allocating any IDs, using the same encoder as a first assignment.
 * @param binding - Selected replica for the proposed tag.
 * @param name - Exact input, including any whitespace.
 * @returns Whether the wire encoder accepts this name for a tag.
 */
export function validTagName(binding: Binding, name: string): boolean {
  try {
    if (typeof name !== "string" || name.length > maxNameBytes) return false;
    tag_names_request(JSON.stringify(binding), exampleTag, name);
    return true;
  } catch {
    return false;
  }
}

/** Hold one identity and grant across every step, allowing the shared sequence to advance.
 * @param db - Mounted reader database.
 * @param view - Live session and library callbacks.
 * @param current - Caller-owned lifetime of the selected article or retry.
 * @returns Detached session inputs and the original library callbacks.
 */
function context(db: IDBDatabase, view: LibraryView, current: () => boolean) {
  const { active, download, refresh, recheck } = view;
  const binding = structuredClone(view.binding);
  const identity = structuredClone(view.identity);
  const scope = confirmedScope(binding);
  const keys = ["server", "account", "library", "device", "epoch"] as const;
  const grant = csrfFor(identity);
  const mounted = () => {
    try {
      return (
        active() &&
        view.active === active &&
        confirmedScope(view.binding).every(
          (id, index) => id === scope[index],
        ) &&
        keys.every((key) => identity[key] === view.identity[key]) &&
        csrfFor(identity) === grant
      );
    } catch {
      return false;
    }
  };
  const session: ArticleSession = {
    binding,
    identity,
    check: () => {
      if (!mounted() || !current()) throw new StaleArticleSelection();
    },
  };
  return { db, session, mounted, download, refresh, recheck };
}
type Context = ReturnType<typeof context>;

/** Recheck the live article before creating or naming a tag and after downloading a creation.
 * @param ctx - Pinned library and view lifetime.
 * @param displayed - Original row, excluding any mutable display text.
 * @param tag - Required existing tag, or absent before a newly created tag reaches the feed.
 */
async function eligible(ctx: Context, displayed: Displayed, tag?: string) {
  const { binding, check } = ctx.session;
  check();
  const { summaries, organization } = await listResourceSnapshot(
    ctx.db,
    binding,
  );
  check();
  const row = summaries.find((item) => item.id === displayed.id);
  if (
    !row ||
    row.lifecycle === "Trashed" ||
    displayed.lifecycle !== row.lifecycle ||
    displayed.folder !== row.folder ||
    displayed.generation !== row.generation ||
    (tag !== undefined && !organization?.tags.includes(tag))
  )
    throw new StaleArticleSelection();
}

/** Check the current device queue and verified cache before one first-name POST.
 * @param ctx - Pinned library and view lifetime.
 * @param displayed - Article shown when the user submitted the name.
 * @param action - Existing tag or the exact accepted creation, before its first download.
 * @param action.id - Selected tag ID.
 * @param action.name - Exact proposed first label.
 * @param action.fresh - Whether a verified creation authorizes naming before download.
 */
async function assign(
  ctx: Context,
  displayed: Displayed,
  action: { id: string; name: string; fresh: boolean },
) {
  const { db, session } = ctx;
  const { binding, check } = session;
  const verify = async () => {
    const library = await archiveLibrary(db, selection(binding, check));
    if (
      library.tag !== undefined ||
      library.pending !== undefined ||
      (await hasPendingEdit(db, library.scope))
    )
      throw new PendingLibraryEdit();
    check();
    if ((await readTagNames(db, binding, [action.id])).has(action.id))
      throw new StaleArticleSelection();
    await eligible(ctx, displayed, action.fresh ? undefined : action.id);
  };
  await verify();
  const progress = { eligibleToSend: false };
  const beforeSend = async () => {
    await verify();
    progress.eligibleToSend = true;
  };
  const { id, name } = action;
  try {
    await assignTagName(db, session, { id, name, beforeSend });
  } catch (error) {
    // The final transport guard can retire just after the verified cache commit.
    if (
      !progress.eligibleToSend ||
      !(error instanceof StaleArticleSelection) ||
      (await readTagNames(db, binding, [id])).get(id) !== name
    )
      throw error;
  }
}

const recheck = async (ctx: Context, error: unknown) => {
  if (error instanceof SessionRejected && ctx.mounted()) {
    try {
      await ctx.recheck();
    } catch {
      // Keep the original result if the mounted account cannot be rechecked.
    }
  }
};

/** Report a failed step without disclosing service text, identifiers or private names.
 * @param ctx - Original library with the session recheck callback.
 * @param error - Failure before a confirmed result for this step.
 * @param naming - Whether the current request is a one-time assignment.
 * @returns Recovery advice for this step only.
 */
async function failure(ctx: Context, error: unknown, naming = false) {
  await recheck(ctx, error);
  if (error instanceof PendingLibraryEdit)
    return "Finish the queued library edit first, then download again.";
  if (error instanceof StaleArticleSelection)
    return "The selection changed. Download again and check the article and existing tag.";
  if (naming) {
    if (
      error instanceof Error &&
      error.message === "Article service unavailable (409)."
    )
      return "This tag couldn’t be named. " + checkName;
    return "Name unconfirmed. " + checkName;
  }
  return "Tag change unconfirmed. Resolve any pending edit and download again before retrying.";
}

/** A failed or interrupted feed pull cannot undo a verified mutation.
 * @param ctx - Mounted library and original download action.
 * @returns Whether the feed pull completed for this selection.
 */
async function download(ctx: Context) {
  try {
    ctx.session.check();
    return await ctx.download();
  } catch (error) {
    await recheck(ctx, error);
    return false;
  }
}

/** Explain terminal outcomes without assuming that a concurrent addition was removed.
 * @param action - Original operation type, including an explicit creation retry.
 * @param outcome - Verified result consumed by the outbox.
 * @returns Whether the operation succeeded and what remains for the reader.
 */
function terminal(action: TagAction, outcome: TagOutcome): Status {
  if (outcome === "RejectedDeleted")
    return stopped("The article was deleted. Tag change declined.");
  if (outcome === "RejectedInvalidState")
    return stopped("Tag change declined. Check the article and tag.");
  if (action.command.command === "CreateTag")
    return saved(
      outcome === "Accepted"
        ? created + nameLater
        : "Tag already exists. Check your tags before adding it.",
    );
  if (outcome === "NoOp") return saved("No change was needed.");
  return saved(
    action.command.command === "AddTag" ? "Tag added." : "Tag removal saved.",
  );
}

/** Settle one explicit command without inferring further work from a queued creation.
 * @param ctx - Mounted reader and isolated service identity.
 * @param action - Original retry or one membership edit.
 * @param resolved - Already verified creation outcome, if delivered before this call.
 * @returns The confirmed result even if a later feed download fails.
 */
async function settle(
  ctx: Context,
  action: TagAction,
  resolved?: TagOutcome,
): Promise<Status> {
  const outcome = resolved ?? (await deliverTag(ctx.db, ctx.session, action));
  const result = terminal(action, outcome);
  if (!(await download(ctx))) result.message += delayed;
  return result;
}

const add = (displayed: Displayed, tag: string): TagAction => ({
  command: {
    command: "AddTag",
    item: displayed.id,
    tag,
    membership: "membership:" + crypto.randomUUID(),
  },
  displayed,
});

/** Advance only after each independent commit, preserving the last completed step.
 * @param ctx - Mounted reader and isolated service identity.
 * @param displayed - Article pinned before the first mutation.
 * @param name - Private label used once, never stored in the mutation queue.
 * @returns Confirmation and recovery advice even when only creation succeeded.
 */
async function createAndAdd(
  ctx: Context,
  displayed: Displayed,
  name: string,
): Promise<Status> {
  await eligible(ctx, displayed);
  const tag = "tag:" + crypto.randomUUID();
  const action = { command: { command: "CreateTag", tag }, displayed } as const;
  const outcome = await deliverTag(ctx.db, ctx.session, action);
  if (outcome !== "Accepted") return settle(ctx, action, outcome);
  try {
    await assign(ctx, displayed, { id: tag, name, fresh: true });
  } catch (error) {
    return saved(created + (await failure(ctx, error, true)) + " " + nameLater);
  }
  if (!(await download(ctx))) return saved(named + delayed + " " + addLater);
  try {
    await eligible(ctx, displayed, tag);
    const result = await settle(ctx, add(displayed, tag));
    return saved(named + " " + result.message);
  } catch (error) {
    return saved(named + " " + (await failure(ctx, error)));
  }
}

/** Dispatch the clicked action while its inputs still belong to the initiating turn.
 * @param ctx - Pinned library and view lifetime.
 * @param request - Explicit selection, never inferred from passive viewing.
 * @returns A verified result or a safe explanation for a failed step.
 */
async function submit(ctx: Context, request: TagSubmission): Promise<Status> {
  const { choice } = request;
  const { kind } = choice;
  if (kind === "retry") {
    const { operation, command } = choice.pending;
    if (typeof operation !== "string") throw new StaleArticleSelection();
    return settle(ctx, {
      command: tagChoice(command, operation),
      retry: operation,
    });
  }
  if (!("displayed" in request)) throw new StaleArticleSelection();
  const displayed = tagWitness(request.displayed.id, request.displayed);
  if (displayed.lifecycle === "Trashed") throw new StaleArticleSelection();
  switch (kind) {
    case "create":
    case "name": {
      const { name } = choice;
      if (!validTagName(ctx.session.binding, name))
        return stopped(
          "Enter a valid tag name without leading or trailing spaces.",
        );
      if (kind === "create") return createAndAdd(ctx, displayed, name);
      try {
        const id = choice.tag;
        await assign(ctx, displayed, { id, name, fresh: false });
        return saved("Tag named.");
      } catch (error) {
        return stopped(await failure(ctx, error, true));
      }
    }
    case "add":
      return settle(ctx, add(displayed, choice.tag));
    case "remove": {
      const { tag, observed } = choice;
      const item = displayed.id;
      return settle(ctx, {
        displayed,
        command: { command: "RemoveTag", item, tag, observed },
      });
    }
  }
}

/** Apply one explicit tag submission, with no automatic replay of uncertain steps.
 * @param db - Reader database for the selected replica.
 * @param view - Live library callbacks scoped to one device.
 * @param request - Clicked action and its caller-owned selection guard.
 * @returns Confirmation of any accepted part, including a no-op, and safe recovery text.
 */
export async function submitArticleTag(
  db: IDBDatabase,
  view: LibraryView,
  request: TagSubmission,
): Promise<Status> {
  let ctx;
  try {
    ctx = context(db, view, request.current);
  } catch {
    return stopped("Check your library session and try again.");
  }
  const result = await submit(ctx, request).catch(async (error: unknown) =>
    stopped(await failure(ctx, error)),
  );
  try {
    if (ctx.mounted()) await ctx.refresh();
  } catch {
    result.message += " Reopen the library to refresh.";
  }
  return result;
}
