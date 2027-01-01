import {
  article_annotation_reconcile,
  prepare_annotation_pull,
  type ArticleAnnotationPull,
} from "../../../target/browser-store/openpaper_browser";
import type {
  AnnotationCommand,
  AnnotationConflict,
  AnnotationView,
} from "./article-annotation-controls";
import {
  AnnotationCheckpointChanged,
  type AnnotationCheckpoint,
  type articleAnnotationStore,
} from "./article-annotation-store";
import type { HighlightRef } from "./article-highlight-store";
import type { ArticleSession } from "./article-transport";
import {
  AnnotationStatusError,
  articleAnnotationTransport,
  type AnnotationAssignment,
} from "./article-annotation-transport";
import { encode, type Pair } from "./article-highlight-checkpoint";
import { pinPreferenceSession } from "./preference-transport";
import { ServiceRateLimited } from "./service-error";
import { SessionRejected } from "./session";

/** One verified article, its displayed durable checkpoint and the live reader fence. */
export type AnnotationDelivery = {
  session: ArticleSession & { signal: AbortSignal };
  ref: HighlightRef;
  text: string;
  store: ReturnType<typeof articleAnnotationStore>;
  checkpoint: AnnotationCheckpoint;
  decision?: Extract<AnnotationCommand, { op: "resolve" }> | undefined;
  committed: (checkpoint: AnnotationCheckpoint, imageChanged: boolean) => void;
};

/** The final checked generation and the first conflict selected by the reducer. */
export type AnnotationOutcome = {
  checkpoint: AnnotationCheckpoint;
  status: Exclude<AnnotationView["status"], "idle" | "working" | "offline">;
  conflicts: readonly AnnotationConflict[];
};

type Transport = NonNullable<
  Awaited<ReturnType<typeof articleAnnotationTransport>>
>;
type Projection = Pair & {
  assignment: AnnotationAssignment | null;
  conflicts: AnnotationOutcome["conflicts"];
  waiting: boolean;
};
type Status = AnnotationOutcome["status"];
const conflict = 409;
const tooLarge = 413;
// Yield after 32 assignments so an open reader cannot monopolize a busy library.
const writeBudget = 32;

/** Translate service failures and documented reducer refusals into UI states.
 * @param error - A failure observed under a still-current enrollment.
 * @returns Display status without exception text or service data.
 */
function failureStatus(error: unknown): Status {
  if (error instanceof ServiceRateLimited) return "rate-limited";
  if (error instanceof SessionRejected) return "sign-in";
  if (error === "Annotation choice changed") return "stale";
  if (
    error === "Highlight count limit" ||
    error === "Highlight byte limit" ||
    (error instanceof AnnotationStatusError && error.status === tooLarge)
  )
    return "full";
  return "retry";
}

class DeliveryPass {
  private readonly session;
  private readonly article;
  private readonly binding;
  private readonly reference;
  private readonly store;
  private readonly committed;
  private readonly token;
  private checkpoint;
  private action;
  private pull: ArticleAnnotationPull | undefined;

  constructor(options: AnnotationDelivery) {
    const { session, ref, text, store, checkpoint, decision, committed } =
      options;
    session.signal.throwIfAborted();
    if (!checkpoint.token) throw new AnnotationCheckpointChanged();
    this.session = pinPreferenceSession(session);
    this.article = { ref: structuredClone(ref), text };
    this.binding = encode(this.session.binding);
    this.reference = encode(this.article.ref);
    this.store = store;
    this.committed = committed;
    this.checkpoint = { ...checkpoint };
    this.token = checkpoint.token;
    this.action = decision
      ? encode({
          ...decision,
          token: this.token,
          fresh: "annotation:" + crypto.randomUUID(),
        })
      : this.syncAction();
  }

  private syncAction() {
    return JSON.stringify({ op: "sync", token: this.token });
  }

  private async check(after?: number) {
    this.session.check();
    await this.store.check(this.checkpoint.generation, this.token);
    this.session.check();
    if (after !== undefined && after !== this.pull?.after())
      throw new AnnotationCheckpointChanged();
  }

  private async snapshot(transport: Transport) {
    const pull = prepare_annotation_pull(
      this.binding,
      this.reference,
      this.article.text,
    );
    this.pull = pull;
    try {
      while (!pull.complete()) {
        const after = pull.after();
        const page = await transport.changes(after);
        await this.check(after);
        this.session.check();
        pull.append(JSON.stringify(page));
      }
    } catch (error) {
      pull.free();
      throw error;
    } finally {
      this.pull = undefined;
    }
    return pull.finish();
  }

  private reconcile(snapshot: string) {
    const action = this.action;
    this.action = this.syncAction();
    return JSON.parse(
      article_annotation_reconcile(
        this.binding,
        this.reference,
        this.article.text,
        this.checkpoint.image,
        this.checkpoint.journal,
        snapshot,
        action,
      ),
    ) as Projection;
  }

  private async publish({ image, journal }: Pair) {
    const previous = this.checkpoint;
    const saved = await this.store.publish(
      previous.generation,
      this.token,
      { image, journal },
      this.session.check,
    );
    this.session.check();
    this.checkpoint = { ...saved };
    await this.check();
    this.session.check();
    if (previous.generation !== saved.generation)
      this.committed({ ...saved }, previous.image !== saved.image);
  }

  private outcome(
    status: Status,
    conflicts: Projection["conflicts"] = [],
  ): AnnotationOutcome {
    return { status, conflicts, checkpoint: { ...this.checkpoint } };
  }

  private complete({ conflicts, waiting }: Projection) {
    if (conflicts.length) return this.outcome("pending", conflicts);
    // A removed create may never have reached the server. Keep its suppression
    // for late arrivals without advertising a write that cannot be sent.
    return this.outcome(waiting ? "uncertain" : "synced");
  }

  private async exchange(transport: Transport) {
    let writes = 0;
    let refreshed = false;
    for (;;) {
      try {
        const snapshot = await this.snapshot(transport);
        this.session.check();
        const next = this.reconcile(snapshot);
        if (next.assignment && writes >= writeBudget)
          return this.outcome("pending");
        await this.publish(next);
        this.session.check();
        if (!next.assignment) return this.complete(next);
        writes++;
        await transport.set(next.assignment);
        await this.check();
        this.session.check();
      } catch (error) {
        if (
          !(error instanceof AnnotationStatusError) ||
          error.status !== conflict ||
          refreshed
        )
          throw error;
        refreshed = true;
        await this.check();
        this.session.check();
      }
    }
  }

  async run() {
    this.session.check();
    const saved = await this.store.read();
    this.session.check();
    if (
      saved.generation !== this.checkpoint.generation ||
      saved.token !== this.token ||
      saved.image !== this.checkpoint.image ||
      saved.journal !== this.checkpoint.journal
    )
      throw new AnnotationCheckpointChanged();
    let result: AnnotationOutcome;
    try {
      const transport = await articleAnnotationTransport(
        this.session,
        this.article,
        (after) => this.check(after),
      );
      this.session.check();
      result = transport
        ? await this.exchange(transport)
        : this.outcome("unavailable");
    } catch (error) {
      if (error instanceof AnnotationCheckpointChanged) throw error;
      result = this.outcome(failureStatus(error));
    }
    await this.check();
    this.session.check();
    return result;
  }
}

/** Deliver one enabled article from complete checked pulls. A lost reply leaves
 * the published intent for a later pass. Retired sessions and changed local
 * checkpoints reject, including while checking an otherwise displayable failure.
 * @param options - Fixed reader, enrollment, and optional displayed conflict choice.
 * @returns Last published checkpoint and checked status for this article only.
 */
export async function deliverAnnotations(
  options: AnnotationDelivery,
): Promise<AnnotationOutcome> {
  return new DeliveryPass(options).run();
}
