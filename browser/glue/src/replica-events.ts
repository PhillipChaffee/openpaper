import { confirmedScope, type Binding } from "./confirmed";

export type ReplicaFeature =
  "favorites" | "reading-positions" | "article-annotations";
export type Events = {
  scope?: readonly string[];
  online: () => void;
  offline: () => void;
  enrollmentChanged: () => void;
  changed: () => void;
};

/** Coordinate tab notifications for one durable replica without treating them as consent.
 * @param binding - Independently selected replica namespace.
 * @param feature - Independently selected preference namespace.
 * @param events - Local connectivity and store observation callbacks.
 * @returns Scoped broadcast and lifetime-bound subscription operations.
 */
export function replicaEvents(
  binding: Binding,
  feature: ReplicaFeature,
  events: Events,
) {
  const key =
    "openpaper:" +
    feature +
    ":1:" +
    JSON.stringify([...confirmedScope(binding), ...(events.scope ?? [])]);
  const enrollmentKey = key + ":enrollment";
  return {
    key,
    enrollmentKey,
    enrollmentVersion() {
      try {
        return localStorage.getItem(enrollmentKey);
      } catch {
        return undefined;
      }
    },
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
