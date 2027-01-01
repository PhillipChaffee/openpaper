import type {
  AnnotationCommand,
  AnnotationConflict,
  AnnotationView,
} from "./article-annotation-controls";
import type {
  AnnotationCheckpoint,
  articleAnnotationStore,
} from "./article-annotation-store";
import type { HighlightRef } from "./article-highlight-store";
import type { ArticleSession } from "./article-transport";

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
