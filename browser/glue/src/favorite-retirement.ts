import {
  checkedEnrollment,
  disabled,
  enrollmentKey,
  isToken,
  type Scope,
} from "./favorite-store-records";
import { retireEnrollment } from "./replica-retirement";

/** Start exact Favorites revocation in one write transaction without a view fence.
 * @param scope - Independently selected replica's authoritative storage namespace.
 * @param token - Enrollment explicitly revoked by the user.
 * @returns Completion after the token is durably retired, or already absent.
 */
export function revokeEnrollment(scope: Scope, token: string): Promise<void> {
  return retireEnrollment(scope, token, {
    key: enrollmentKey,
    isToken,
    checked: checkedEnrollment,
    disabled,
    invalid: "Invalid Favorites enrollment",
    failed: "Favorites retirement failed",
  });
}
