import type { Binding } from "./confirmed";
import { replicaEvents, type Events } from "./replica-events";

/** Bind sibling tab notifications to the existing Favorites namespace.
 * @param binding - Independently selected replica namespace.
 * @param events - Local connectivity and store observation callbacks.
 * @returns Scoped broadcast and lifetime-bound subscription operations.
 */
export function favoriteEvents(binding: Binding, events: Events) {
  return replicaEvents(binding, "favorites", events);
}
