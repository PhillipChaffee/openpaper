const networkTimeout = 15_000;

/**
 * Bound one network step, including response consumption, independently of
 * the time spent processing earlier verified pages.
 * @param parent - Optional cancellation owned by the current selected view.
 * @param operation - Network work that shares a single abort signal.
 * @param message - Explanation for the operation that reached its deadline.
 * @returns Completed operation before cancellation or its deadline.
 */
export async function networkStep<T>(
  parent: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
  message: string,
): Promise<T> {
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = controller.signal;
  let rejectStopped: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject;
  });
  const abort = () => {
    rejectStopped(signal.reason as unknown);
  };
  const forward = () => {
    controller.abort(parent?.reason as unknown);
  };
  signal.addEventListener("abort", abort, { once: true });
  parent?.addEventListener("abort", forward, { once: true });
  const timer = setTimeout(() => {
    controller.abort(Error(message));
  }, networkTimeout);
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => operation(signal)),
      stopped,
    ]);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", forward);
    signal.removeEventListener("abort", abort);
  }
}
