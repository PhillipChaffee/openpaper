import {
  checkedEnrollment,
  disabled,
  enrollmentKey,
  isToken,
  type Scope,
} from "./favorite-store-records";

/** Start exact enrollment revocation in one write transaction without a view fence.
 * @param scope - Independently selected replica's authoritative storage namespace.
 * @param token - Enrollment explicitly revoked by the user.
 * @returns Completion after the token is durably retired, or already absent.
 */
export function revokeEnrollment(scope: Scope, token: string): Promise<void> {
  if (!isToken(token))
    return Promise.reject(Error("Invalid Favorites enrollment"));
  return new Promise((resolve, reject) => {
    const tx = scope.db.transaction(["rows", "revisions"], "readwrite", {
      durability: "strict",
    });
    const rows = tx.objectStore("rows");
    const revisions = tx.objectStore("revisions");
    const revisionKey = [...scope.keys];
    const rowKey = [...scope.keys, enrollmentKey];
    const revision = revisions.get(revisionKey);
    const request = rows.get(rowKey);
    let cause: unknown;
    request.onsuccess = () => {
      try {
        const { enrollment, generation } = checkedEnrollment(
          (revision.result as number | undefined) ?? 0,
          request.result as unknown,
        );
        if (enrollment.token !== token) return;
        if (!Number.isSafeInteger(generation + 1))
          throw Error("Invalid storage generation");
        rows.put(disabled(), rowKey);
        revisions.put(generation + 1, revisionKey);
      } catch (error) {
        cause = error;
        tx.abort();
      }
    };
    tx.onabort = () => {
      reject(
        cause instanceof Error
          ? cause
          : (tx.error ?? Error("Favorites retirement failed")),
      );
    };
    tx.oncomplete = () => {
      resolve();
    };
  });
}
