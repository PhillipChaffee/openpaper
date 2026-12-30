type Scope = { db: IDBDatabase; keys: readonly string[] };
type Enrollment = { token: string | null };
type Policy = {
  key: string;
  isToken: (token: unknown) => boolean;
  checked: (
    generation: number,
    raw: unknown,
  ) => { generation: number; enrollment: Enrollment };
  disabled: () => unknown;
  invalid: string;
  failed: string;
};

/** Start exact enrollment revocation in one write transaction without a view fence.
 * @param scope - Independently selected replica's authoritative storage namespace.
 * @param token - Enrollment explicitly revoked by the user.
 * @param policy - Feature-specific metadata decoder and disabled envelope.
 * @returns Completion after the token is durably retired, or already absent.
 */
export function retireEnrollment(
  scope: Scope,
  token: string,
  policy: Policy,
): Promise<void> {
  if (!policy.isToken(token)) return Promise.reject(Error(policy.invalid));
  return new Promise((resolve, reject) => {
    const tx = scope.db.transaction(["rows", "revisions"], "readwrite", {
      durability: "strict",
    });
    const rows = tx.objectStore("rows");
    const revisions = tx.objectStore("revisions");
    const revisionKey = [...scope.keys];
    const rowKey = [...scope.keys, policy.key];
    const revision = revisions.get(revisionKey);
    const request = rows.get(rowKey);
    let cause: unknown;
    request.onsuccess = () => {
      try {
        const { enrollment, generation } = policy.checked(
          (revision.result as number | undefined) ?? 0,
          request.result as unknown,
        );
        if (enrollment.token !== token) return;
        if (!Number.isSafeInteger(generation + 1))
          throw Error("Invalid storage generation");
        rows.put(policy.disabled(), rowKey);
        revisions.put(generation + 1, revisionKey);
      } catch (error) {
        cause = error;
        tx.abort();
      }
    };
    tx.onabort = () => {
      reject(
        cause instanceof Error ? cause : (tx.error ?? Error(policy.failed)),
      );
    };
    tx.oncomplete = () => {
      resolve();
    };
  });
}
