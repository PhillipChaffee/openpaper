import type { selection } from "./archive-outbox-store";

/** An earlier change or in-flight assignment occupies this library. */
export class PendingLibraryEdit extends Error {
  constructor() {
    super("Resolve the existing library edit before changing an article.");
  }
}

/** Exclude first-name assignment and fresh order reservation across same-origin tabs.
 * @param db - Store shared by this reader's connections.
 * @param view - Pinned confirmed scope and live caller guard.
 * @param run - Operation held until its final protected store or network step settles.
 * @returns The explicit operation's result. Contention requires a new user action.
 */
export function withOrderNameLock<T>(
  db: IDBDatabase,
  view: ReturnType<typeof selection>,
  run: () => Promise<T>,
): Promise<T> {
  view.check();
  const locks = (globalThis.navigator as Partial<Navigator> | undefined)?.locks;
  if (!locks) throw Error("Cross-tab library coordination is unavailable.");
  const key = JSON.stringify(["openpaper-order-name", db.name, view.identity]);
  return locks.request(key, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new PendingLibraryEdit();
    view.check();
    return run();
  });
}
