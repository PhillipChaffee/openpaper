import {
  reading_position_request,
  supports_reading_positions,
  verify_reading_position_reply,
} from "../../../target/browser-store/openpaper_browser";
import type { ArticleSession } from "./article-transport";
import { preferenceTransport } from "./preference-transport";

/** Exact plaintext generation and digest, with its positive Unicode scalar length. */
export type PositionRef = {
  item: string;
  generation: number;
  digest: string;
  length: number;
};

/** Conditional assignment of a zero-based Unicode scalar offset below length. */
export type PositionAssignment = PositionRef & {
  expected_revision: number;
  offset: number;
};

/** Authoritative server coordinate. Revision zero has a null offset. */
export type PositionEntry = {
  item: string;
  generation: number;
  digest: string;
  revision: number;
  offset: number | null;
};

const referenceMembers = ["item", "generation", "digest", "length"];
const assignmentMembers = [...referenceMembers, "expected_revision", "offset"];

/** Freeze the exact selection before the first asynchronous fence.
 * @param position - Caller-selected plaintext coordinate or article reference.
 * @param assigned - Whether the fixed route requires assignment members.
 * @returns Serialized input for the Rust request and reply verifiers.
 */
function selectionFor(position: PositionRef, assigned: boolean) {
  try {
    const expected = assigned ? assignmentMembers : referenceMembers;
    const keys = Reflect.ownKeys(position);
    if (
      keys.length !== expected.length ||
      !expected.every((key) => keys.includes(key))
    )
      throw Error();
    const selection = JSON.stringify({ ...position });
    if (Object.keys(JSON.parse(selection) as object).length !== expected.length)
      throw Error();
    return selection;
  } catch {
    throw Error("Invalid reading position selection.");
  }
}

/** Negotiate exact reading positions for a currently opted-in browser replica.
 * @param request - Independently verified reader identity and selection fence.
 * @param checkEnrollment - Durable check that must reject a disabled or retired enrollment.
 * @returns Verified position lookup and conditional assignment, or undefined on a valid older service.
 */
export async function readingPositionTransport(
  request: ArticleSession,
  checkEnrollment: () => Promise<unknown>,
) {
  const transport = await preferenceTransport(
    request,
    () => checkEnrollment(),
    {
      timedOut: "Reading position request timed out.",
      supports: supports_reading_positions,
      request: reading_position_request,
      verify: verify_reading_position_reply,
    },
  );
  if (!transport) return undefined;
  const { guard, exchange } = transport;
  guard();
  return {
    guard,
    get: async (ref: PositionRef) => {
      const verified = await exchange(
        "/v2/reading-position/get",
        selectionFor(ref, false),
      );
      guard();
      return JSON.parse(verified) as PositionEntry;
    },
    set: async (assignment: PositionAssignment) => {
      const verified = await exchange(
        "/v2/reading-position/set",
        selectionFor(assignment, true),
      );
      guard();
      return JSON.parse(verified) as PositionEntry;
    },
  };
}
