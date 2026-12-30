import type { PositionRef } from "./reading-position-transport";
import {
  checkedEnrollment,
  enrollmentKey,
} from "./reading-position-retirement";
import { readCheckpoint } from "./storage";
import {
  checkedMovement,
  checkedReceipt,
  checkedRef,
  reopen,
  rowKey,
  type Action,
  type Movement,
  type Projection,
  type Row,
  type Scope,
  type Snapshot,
} from "./reading-position-store-records";

export type JournalMovement = Movement & {
  recovering: boolean;
  recoveryFence: string | null;
  precedingFence: string | null;
  unbacked: boolean;
};
export type JournalRequest = JournalMovement & {
  token: string;
  ref: PositionRef;
  guard: () => void;
};

/** Read the exact journal row and its enrollment in one consistent checkpoint.
 * @param scope - Pinned confirmed replica storage namespace.
 * @param selection - Independently validated document, enrollment token and live view.
 * @param selection.ref - Exact plaintext identity and scalar count.
 * @param selection.token - Captured user consent for the selected replica.
 * @param selection.guard - Synchronous ownership check surrounding the read.
 * @returns Generation and verified row, or no row if the enrollment was retired.
 */
export async function readJournalSnapshot(
  scope: Scope,
  selection: { ref: PositionRef; token: string; guard: () => void },
): Promise<Snapshot> {
  const { ref, token, guard } = selection;
  guard();
  const saved = await readCheckpoint(scope.db, scope.keys, [
    enrollmentKey,
    rowKey(ref),
  ]);
  guard();
  const { generation, enrollment } = checkedEnrollment(
    saved.generation,
    saved.values[0],
  );
  const rows =
    enrollment.token === token
      ? [reopen(ref, saved.values[1], enrollment)]
      : [];
  return { generation, enrollment, rows };
}

/** Detach an exact journal transition before any asynchronous store operation.
 * @param request - Captured scalar, authority revision and enrollment fence.
 * @returns A move action with the information needed for the atomic revision comparison.
 */
export function checkedJournalEdit(request: JournalRequest) {
  const { token, recovering, unbacked, guard, receipt, revision, offset } =
    request;
  const ref = checkedRef(request.ref);
  const movement = checkedMovement(ref, { receipt, revision, offset });
  return {
    token: checkedReceipt(token),
    ref,
    guard,
    receipt,
    action: { kind: "move" as const, offset: movement.offset },
    journal: {
      ...movement,
      recovering,
      unbacked,
      recoveryFence:
        request.recoveryFence === null
          ? null
          : checkedReceipt(request.recoveryFence),
      precedingFence:
        request.precedingFence === null
          ? null
          : checkedReceipt(request.precedingFence),
    },
  };
}

/** Permit revision equality or a freshly confirmed immediate own successor.
 * @param row - Current exact document authority at the write generation.
 * @param request - Captured revision, receipt and recovery mode.
 * @param firstReceipt - Receipt seen at the first CAS attempt of an unbacked movement.
 * @returns Whether this receipt can be newly consumed at this authority.
 */
export function acceptsMovement(
  row: Row | null | undefined,
  request: JournalMovement,
  firstReceipt: string | null | undefined,
) {
  return (
    row?.receipt !== request.receipt &&
    (!request.unbacked ||
      firstReceipt === undefined ||
      (row?.receipt ?? null) === firstReceipt) &&
    (row?.recoveryFence === undefined ||
      row.recoveryFence === request.recoveryFence ||
      row.recoveryFence === request.precedingFence) &&
    ((row?.projection.revision ?? 0) === request.revision ||
      (!request.recovering && row?.acknowledged === request.revision + 1))
  );
}

/** Retain proof of an exact own acknowledgement and fence unbacked local choices.
 * @param row - Previously verified state, or absence.
 * @param projection - Validated resulting authority and conflict outcome.
 * @param edit - Transition and optional journal choice which produced the authority.
 * @param edit.action - Actual reducer transition, including matching acknowledgement evidence.
 * @param edit.journal - Captured synchronous backup and recovery fence, if present.
 * @returns Optional evidence associated with this authority revision.
 */
export function movementMetadata(
  row: Row | null | undefined,
  projection: Projection,
  edit: { action: Action; journal: JournalMovement | undefined },
) {
  const { action, journal } = edit;
  const acknowledged =
    (action.kind === "ack" && !projection.conflict) ||
    row?.acknowledged === projection.revision;
  const recoveryFence = journal?.unbacked
    ? journal.receipt
    : row?.projection.revision === projection.revision
      ? row.recoveryFence
      : undefined;
  return {
    ...(acknowledged ? { acknowledged: projection.revision } : {}),
    ...(recoveryFence === undefined ? {} : { recoveryFence }),
  };
}
