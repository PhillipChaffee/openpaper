import {
  article_annotations_request,
  supports_article_annotations,
  verify_article_annotations_reply,
} from "../../../target/browser-store/openpaper_browser";
import type { HighlightRef } from "./article-highlight-store";
import type { ArticleSession } from "./article-transport";
import type { Binding } from "./confirmed";
import { preferenceTransport } from "./preference-transport";

export { AnnotationStatusError } from "./article-transport";

type Selection =
  | { start: number; end: number; note: string }
  | { start: null; end: null; note: null };

/** Conditional assignment of an exact scalar span or its tombstone. */
export type AnnotationAssignment = Selection & {
  id: string;
  expected_revision: number;
};
/** Authoritative live selection or permanent tombstone with a positive revision. */
export type AnnotationEntry = Selection & { id: string; revision: number };
/** A verified page scoped to one article and its independently selected replica. */
export type AnnotationPage = HighlightRef & {
  destination: Binding["remote"];
  epoch: string;
  after: number;
  entries: AnnotationEntry[];
  more: boolean;
};

type Article = { ref: HighlightRef; text: string };
const invalid = "Invalid article annotations";
const referenceMembers = ["item", "generation", "digest"];
const assignmentMembers = ["id", "expected_revision", "start", "end", "note"];
const identityMembers = ["server", "library", "account", "device", "epoch"];
const bindingMembers = [
  "local",
  "remote",
  "epoch",
  "device",
  "incarnation",
  "last_sequence",
];
const destinationMembers = ["server", "library", "account"];
const surrogate = /[\uD800-\uDFFF]/u;

/** Capture exactly the own, enumerable data fields without invoking accessors.
 * @param value - Candidate object at the JavaScript boundary.
 * @param members - Complete set of allowed wire or selection fields.
 * @returns A plain snapshot with the original field values.
 */
function fields(value: unknown, members: string[]) {
  try {
    if (
      !value ||
      typeof value !== "object" ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      Reflect.ownKeys(value).length !== members.length
    )
      throw Error();
    return Object.fromEntries(
      members.map((key) => {
        const field = Object.getOwnPropertyDescriptor(value, key);
        if (!field?.enumerable || !("value" in field)) throw Error();
        return [key, field.value as unknown];
      }),
    );
  } catch {
    throw Error(invalid);
  }
}

/** Reject values whose JSON or UTF-8 encoding would change them.
 * @param value - Candidate scalar drawn from an inspected data field.
 * @returns The literal wire scalar for Rust's domain validation.
 */
function scalar(value: unknown) {
  if (value === null) return value;
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    !Object.is(value, -0)
  )
    return value;
  if (typeof value === "string" && !surrogate.test(value)) return value;
  throw Error(invalid);
}

/** Snapshot wire scalars without running any caller-provided coercion.
 * @param value - Candidate operation, identity or reference.
 * @param members - Exact names of the scalar data fields.
 * @returns An immutable JSON-ready snapshot.
 */
function wireFields(value: unknown, members: string[]) {
  return Object.fromEntries(
    Object.entries(fields(value, members)).map(([key, field]) => [
      key,
      scalar(field),
    ]),
  );
}

/** Reject ambiguous replica arguments before shared session pinning.
 * @param request - Independently chosen reader session and replica.
 * @returns Exact own-data replica and identity snapshots for the proof and the transport.
 */
function selectAnnotationSession(request: ArticleSession) {
  const identity = wireFields(
    sessionData(request, "identity"),
    identityMembers,
  );
  const { remote, ...binding } = fields(
    sessionData(request, "binding"),
    bindingMembers,
  );
  const selected = wireFields(
    binding,
    bindingMembers.filter((key) => key !== "remote"),
  );
  const destination = wireFields(remote, destinationMembers);
  if (
    !identityMembers.every((key) => typeof identity[key] === "string") ||
    typeof selected["local"] !== "string" ||
    typeof selected["incarnation"] !== "string" ||
    typeof selected["last_sequence"] !== "number" ||
    selected["last_sequence"] < 0 ||
    identity["epoch"] !== selected["epoch"] ||
    identity["device"] !== selected["device"] ||
    !destinationMembers.every((key) => identity[key] === destination[key])
  )
    throw Error(invalid);
  return {
    identity: identity as unknown as ArticleSession["identity"],
    binding: { ...selected, remote: destination } as unknown as Binding,
  };
}

/** Require an own data property so the selected session cannot switch during validation.
 * @param request - Caller-owned live reader session.
 * @param key - Selected identity or binding property.
 * @returns The literal selected value, without invoking getters.
 */
function sessionData(request: ArticleSession, key: "binding" | "identity") {
  try {
    const field = Object.getOwnPropertyDescriptor(request, key);
    if (!field?.enumerable || !("value" in field)) throw Error();
    return field.value as unknown;
  } catch {
    throw Error(invalid);
  }
}

/** Negotiate annotation sync only after receiving explicit enrollment for this article.
 * @param request - Independently selected reader session and liveness fence.
 * @param article - Exact article reference and immutable plaintext used to verify selections.
 * @param checkEnrollment - Durable check rejecting disabled or retired enrollment and stale cursors.
 * @returns Verified changes and assignment transport, or undefined on an older service.
 */
export async function articleAnnotationTransport(
  request: ArticleSession,
  article: Article,
  checkEnrollment: (after?: number) => Promise<unknown>,
) {
  if (typeof checkEnrollment !== "function") throw Error(invalid);
  const selected = fields(article, ["ref", "text"]);
  const reference = JSON.stringify(
    wireFields(selected["ref"], referenceMembers),
  );
  const text = scalar(selected["text"]);
  if (typeof text !== "string") throw Error(invalid);
  const transport = await preferenceTransport(request, checkEnrollment, {
    timedOut: "Article annotation request timed out.",
    select: selectAnnotationSession,
    checkCapabilityFrames: true,
    prove: (binding) => {
      article_annotations_request(
        binding,
        reference,
        text,
        JSON.stringify({ after: 0 }),
      );
    },
    supports: supports_article_annotations,
    request: (binding, operation) =>
      article_annotations_request(binding, reference, text, operation),
    verify: (binding, operation, reply) =>
      verify_article_annotations_reply(
        binding,
        reference,
        text,
        operation,
        reply,
      ),
  });
  if (!transport) return undefined;
  const { guard, exchange } = transport;
  guard();
  return {
    guard,
    changes: async (after: number) => {
      const verified = await exchange(
        "/v2/article-annotations/changes",
        JSON.stringify({ after: scalar(after) }),
        after,
      );
      guard();
      return JSON.parse(verified) as AnnotationPage;
    },
    set: async (assignment: AnnotationAssignment) => {
      const verified = await exchange(
        "/v2/article-annotations/set",
        JSON.stringify(wireFields(assignment, assignmentMembers)),
      );
      guard();
      return (JSON.parse(verified) as { entry: AnnotationEntry }).entry;
    },
  };
}
