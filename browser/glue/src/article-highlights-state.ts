import type {
  Highlight,
  HighlightAction,
  articleHighlightStore,
} from "./article-highlight-store";
import type { highlightDownload } from "./highlight-download";
import { paintHighlights } from "./reading-highlight-selection";
import type { ReadingNavigation } from "./reading-position";

export type Passage = Pick<Highlight, "start" | "end" | "quote">;
type Store = ReturnType<typeof articleHighlightStore>;
const pendingMessage = "Highlights are loading or saving. Try again shortly.";
const refreshMessage = "Refresh highlights before making another change.";
const duplicateMessage =
  "Already highlighted. Open Highlights and notes to edit it.";
const fieldLimit = 16_384;
export const selectionLimitMessage =
  "Select a shorter passage of 16,384 UTF-8 bytes or fewer.";
const noteLimitMessage = "Shorten the note to 16,384 UTF-8 bytes or fewer.";

/** Translate only the two recoverable transition errors emitted by Wasm.
 * @param error - Rejection from a local operation.
 * @returns Safe guidance when the stored image remains valid.
 */
function limitMessage(error: unknown) {
  if (error === "Highlight count limit")
    return "This article has reached its highlight limit. Remove a highlight to add another.";
  if (error === "Highlight byte limit")
    return "This article has no room for that change. Shorten a note or remove a highlight.";
  return undefined;
}

/** Give immediate guidance for a known individual field limit before the Rust transition.
 * @param text - Literal note or selected passage.
 * @returns Whether the UTF-8 encoding exceeds the model's field size limit.
 */
export function exceedsFieldLimit(text: string) {
  return new TextEncoder().encode(text).length > fieldLimit;
}

/** Compare positions in the same immutable article, including repeated excerpts.
 * @param left - First checked passage.
 * @param right - Second checked passage from the same opening.
 * @returns Whether both identify the same half-open span.
 */
export function samePassage(left: Passage, right: Passage) {
  return left.start === right.start && left.end === right.end;
}

type StateOptions = {
  active: () => boolean;
  open: () => Store;
  changed: () => void;
  download: ReturnType<typeof highlightDownload>;
  report: (message: string) => void;
};

/** Serialize checked reads and writes, updating marks only after successful storage. */
export class LocalHighlights {
  private rows: Highlight[] = [];
  private ready = false;
  private busy = false;
  private waiting: ((rows: Highlight[]) => void) | undefined;
  private clear = () => {};

  private readonly navigation: ReadingNavigation;
  private readonly options: StateOptions;

  constructor(navigation: ReadingNavigation, options: StateOptions) {
    this.navigation = navigation;
    this.options = options;
  }

  blocked() {
    return this.busy ? pendingMessage : !this.ready ? refreshMessage : "";
  }

  private async run(
    operation: () => Promise<Highlight[]>,
    messages: { pending: string; success: string; failure: string },
  ) {
    const { active, report } = this.options;
    if (!active()) return undefined;
    if (this.busy) {
      report(pendingMessage);
      return undefined;
    }
    this.busy = true;
    report(messages.pending);
    try {
      const latest = await operation();
      if (!active()) return undefined;
      this.rows = latest;
      this.ready = true;
      this.clear();
      this.clear = paintHighlights(this.navigation, latest);
      this.options.download.present(latest.length > 0);
      report(messages.success);
      return latest;
    } catch (error) {
      if (!active()) return undefined;
      const limit = limitMessage(error);
      if (!limit) this.ready = false;
      report(limit ?? messages.failure);
      return limit;
    } finally {
      this.busy = false;
      if (this.waiting) this.repaint(this.waiting);
    }
  }

  repaint(update: (rows: Highlight[]) => void) {
    if (this.busy) {
      this.waiting = update;
      return;
    }
    this.waiting = undefined;
    void this.read(true).then((rows) => {
      if (Array.isArray(rows) && this.options.active()) update(rows);
    });
  }

  read(initial: boolean) {
    return this.run(() => this.options.open().read(), {
      pending: "Loading highlights…",
      success: initial ? "" : "Highlights refreshed. Review any unsaved draft.",
      failure:
        "Could not load highlights. Use Refresh highlights to try again.",
    });
  }

  change(action: HighlightAction) {
    if (action.op !== "remove" && exceedsFieldLimit(action.note)) {
      if (this.options.active()) this.options.report(noteLimitMessage);
      return Promise.resolve(undefined);
    }
    const reason = this.blocked();
    if (reason) {
      if (this.options.active()) this.options.report(reason);
      return Promise.resolve(undefined);
    }
    return this.run(
      async () => {
        const rows = await this.options.open().change(action);
        this.options.changed();
        return rows;
      },
      {
        pending: "Saving changes…",
        success: "Changes saved on this device.",
        failure:
          "Could not save highlights. Your changes may be out of date. Use Refresh highlights before retrying.",
      },
    );
  }

  /** Save one checked passage and report only a committed result.
   * @param passage - Verified scalar coordinates for this particular click.
   * @param update - Publish the latest saved rows to the active disclosure.
   * @returns Visible confirmation or safe retry guidance.
   */
  async add(passage: Passage, update: (rows: Highlight[]) => void) {
    const preparation = this.prepareAdd(passage, update);
    const message =
      typeof preparation === "string" ? preparation : await preparation;
    if (message) return message;
    const result = await this.change({
      op: "add",
      id: "annotation:" + crypto.randomUUID(),
      start: passage.start,
      end: passage.end,
      note: "",
    });
    if (typeof result === "string") return result;
    if (!result || !this.options.active())
      return "Could not save highlight. Refresh highlights before retrying.";
    update(result);
    return "Highlight saved on this device.";
  }

  private prepareAdd(passage: Passage, update: (rows: Highlight[]) => void) {
    const reason = this.blocked();
    if (reason) return reason;
    if (!this.rows.some((row) => samePassage(row, passage))) return "";
    return this.recheckDuplicate(passage, update);
  }

  private async recheckDuplicate(
    passage: Passage,
    update: (rows: Highlight[]) => void,
  ) {
    const latest = await this.read(false);
    if (!Array.isArray(latest) || !this.options.active()) return refreshMessage;
    update(latest);
    return latest.some((row) => samePassage(row, passage))
      ? duplicateMessage
      : "";
  }

  stop() {
    this.options.download.stop();
    this.clear();
    this.clear = () => {};
    this.rows = [];
  }
}
