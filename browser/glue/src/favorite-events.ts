import { confirmedScope, type Binding } from "./confirmed";

type Events = {
  online: () => void;
  offline: () => void;
  enrollmentChanged: () => void;
  changed: () => void;
};

/** Coordinate tab notifications for one durable replica without treating them as consent.
 * @param binding - Independently selected replica namespace.
 * @param events - Local connectivity and store observation callbacks.
 * @returns Scoped broadcast and lifetime-bound subscription operations.
 */
export function favoriteEvents(binding: Binding, events: Events) {
  const key =
    "openpaper:favorites:1:" + JSON.stringify(confirmedScope(binding));
  const enrollmentKey = key + ":enrollment";
  return {
    notify(enrollment = false) {
      try {
        localStorage.setItem(
          enrollment ? enrollmentKey : key,
          crypto.randomUUID(),
        );
      } catch {
        // IndexedDB remains authoritative when the change notification is blocked.
      }
    },
    start(signal: AbortSignal) {
      const options = { signal };
      window.addEventListener("online", events.online, options);
      window.addEventListener("offline", events.offline, options);
      window.addEventListener(
        "storage",
        (event) => {
          if (event.key === null || event.key === enrollmentKey)
            events.enrollmentChanged();
          else if (event.key === key) events.changed();
        },
        options,
      );
    },
  };
}
