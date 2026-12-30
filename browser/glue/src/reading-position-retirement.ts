import {
  decodeEnrollment,
  disabled,
  isToken,
  packEnrollment,
} from "./reading-position-store-records";
import { retireEnrollment } from "./replica-retirement";
import { readCheckpoint } from "./storage";

export const enrollmentKey = "enrollment";
const corrupt = "Invalid stored reading position checkpoint";
type Scope = { db: IDBDatabase; keys: readonly string[] };

/** Validate the generation and enrollment together before any state transition.
 * @param generation - Observed revision of the selected replica.
 * @param raw - Enrollment record read at that revision, if present.
 * @returns Verified metadata with a detached pending index.
 */
export function checkedEnrollment(generation: number, raw: unknown) {
  const missing = raw === undefined;
  if (
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    (generation === 0) !== missing
  )
    throw Error(corrupt);
  return {
    generation,
    enrollment: missing ? disabled() : decodeEnrollment(raw),
  };
}

/** Read durable metadata without accessing unrelated stored text or position rows.
 * @param scope - Independent database namespace.
 * @param guard - Optional view fence checked around the read.
 * @returns Checked enrollment at its observed storage generation.
 */
export async function readEnrollment(scope: Scope, guard?: () => void) {
  guard?.();
  const { generation, values } = await readCheckpoint(scope.db, scope.keys, [
    enrollmentKey,
  ]);
  guard?.();
  return checkedEnrollment(generation, values[0]);
}

/** Start exact reading position retirement without needing a mounted reader.
 * @param scope - Independently selected replica's authoritative namespace.
 * @param token - Enrollment explicitly revoked by the user.
 * @returns Completion after durable retirement, or an already absent token.
 */
export function revokePositionEnrollment(scope: Scope, token: string) {
  return retireEnrollment(scope, token, {
    key: enrollmentKey,
    isToken,
    checked: checkedEnrollment,
    disabled: () => packEnrollment(disabled()),
    invalid: "Invalid reading position enrollment",
    failed: "Reading position retirement failed",
  });
}
