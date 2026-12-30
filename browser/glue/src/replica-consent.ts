type View = {
  current: () => boolean;
  begin: (wanted: boolean) => void;
  failed: (wanted: boolean) => void;
  complete: (wanted: boolean) => Promise<void>;
};
export type EnrollmentRequest = {
  token: string;
  current: () => boolean;
  selected: (token: string) => void;
};
type Attempt = {
  token: string;
  revoked: boolean;
  retirement?: Promise<boolean> | undefined;
};

/** Sequence explicit consent while retiring the captured generation immediately.
 * @param enroll - Feature-specific explicit opt-in with a single-use proposal.
 * @param retireExact - Durable retirement of the captured token regardless of the view.
 * @param view - Guarded presentation callbacks for this reader.
 * @returns Consent change handler and its current transition boundary.
 */
export function replicaConsent(
  enroll: (request: EnrollmentRequest) => Promise<void>,
  retireExact: (token: string) => Promise<void>,
  view: View,
) {
  let intent = 0;
  let transitions = 0;
  let writes = Promise.resolve();
  let pending: Attempt | null = null;
  const retire = (token: string) =>
    retireExact(token).then(
      () => true,
      () => false,
    );
  const change = (wanted: boolean, token: string | null) => {
    if (!view.current()) return;
    const prior = pending;
    const attempt: Attempt | null = wanted
      ? { token: crypto.randomUUID(), revoked: false }
      : null;
    const retiring = wanted ? null : (token ?? prior?.token);
    const retired = retiring ? retire(retiring) : undefined;
    if (!wanted && prior) {
      prior.revoked = true;
      prior.retirement = retired;
    }
    pending = attempt;
    const currentIntent = ++intent;
    ++transitions;
    view.begin(wanted);
    const current = () => view.current() && currentIntent === intent;
    writes = writes.then(async () => {
      try {
        const retirement = !wanted && prior ? prior.retirement : retired;
        if (retirement && !(await retirement))
          throw Error("Could not retire enrollment");
        if (attempt && current())
          await enroll({
            token: attempt.token,
            current,
            selected: acceptEnrollment(attempt, retire),
          });
      } catch {
        if (current()) view.failed(wanted);
      } finally {
        --transitions;
      }
      if (current()) await view.complete(wanted);
    });
  };
  return {
    change,
    intent: () => intent,
    pending: () => transitions !== 0,
    adopted: () => {
      pending = null;
    },
    settled: () => writes,
  };
}

/** Capture the chosen generation even if consent was reversed while enable was completing.
 * @param attempt - Owning opt-in and any exact retirement already requested.
 * @param retire - Independent retirement operation for a known generation.
 * @returns Callback for the durable store's selected token.
 */
function acceptEnrollment(
  attempt: Attempt,
  retire: (token: string) => Promise<boolean>,
) {
  return (actual: string) => {
    if (actual === attempt.token) return;
    attempt.token = actual;
    if (attempt.revoked) attempt.retirement = retire(actual);
  };
}
