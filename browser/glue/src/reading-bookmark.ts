const saveDelay = 250;

/**
 * Read a bounded Unicode scalar offset from the preference store.
 * @param key - Isolated preference namespace.
 * @param length - Scalar count in this exact revision.
 * @returns Stored scalar or undefined when no valid bookmark can be read.
 */
export function remembered(key: string | undefined, length: number) {
  if (!key) return undefined;
  try {
    const value = localStorage.getItem(key);
    const offset = Number(value);
    if (
      value === String(offset) &&
      Number.isSafeInteger(offset) &&
      offset >= 0 &&
      offset < length
    )
      return offset;
  } catch {
    // The plaintext remains available when preferences are blocked.
  }
  return undefined;
}

/** Save the latest scalar position once per scroll burst or explicit jump.
 * @param key - Exact article revision in this replica.
 * @param current - Current scalar, or undefined during temporary passage inspection.
 * @param move - Notify the movement subscriber after an intentional change.
 * @returns Scheduled and immediate writes, both deduplicated.
 */
export function positionWriter(
  key: string | undefined,
  current: () => number | undefined,
  move: (offset: number) => void,
) {
  let saved = current();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const persist = (intentional = true) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const anchor = current();
    if (!key || anchor === undefined || saved === anchor) return false;
    saved = anchor;
    try {
      localStorage.setItem(key, String(anchor));
    } catch {
      /* A blocked preference store cannot block reading. */
    }
    if (intentional) move(anchor);
    return true;
  };
  const schedule = () => {
    timer ??= setTimeout(persist, saveDelay);
  };
  return { persist, schedule };
}
