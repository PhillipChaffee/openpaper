import "fake-indexeddb/auto";
import { type ArticleSession } from "./article-transport";
import { identity, remote } from "./favorites-transport-fixture";
import { readingPositionStore } from "./reading-position-store";
import { mockPositionService, ref } from "./reading-position-transport-fixture";
import type { PositionRef } from "./reading-position-transport";
import { openStore } from "./storage";

/** A storage-only action in a live synthetic view needs no additional fence. */
export const guard = () => {};

/** Open durable position storage under an independent synthetic login.
 * @returns Open database, scoped store, mutable session and service handlers.
 */
export async function openPositionSync() {
  const service = mockPositionService();
  const selected: ArticleSession = service.selected;
  const db = await openStore("position-sync-" + crypto.randomUUID(), guard);
  return {
    db,
    selected,
    store: readingPositionStore(db, selected.binding),
    service,
  };
}

/** Distinguish independent plaintext versions without changing the test account.
 * @param generation - Exact article generation.
 * @returns Complete reference selected independently of a wire response.
 */
export function reference(generation: number) {
  return { ...ref, generation };
}

/** Construct an authority reply for an independently selected plaintext version.
 * @param article - Identified plaintext and scalar length.
 * @param revision - Revision returned by the synthetic server.
 * @param offset - Zero-based scalar coordinate, or null for absence.
 * @returns Wire response with exactly the permitted fields.
 */
export function reply(
  article: PositionRef,
  revision: number,
  offset: number | null,
) {
  const { item, generation, digest } = article;
  return Response.json({
    destination: remote,
    epoch: identity.epoch,
    entry: { item, generation, digest, revision, offset },
  });
}

/** Inspect the exact fixed-route requests received by the service.
 * @param service - Synthetic transport whose requests will be inspected.
 * @returns Route and independently decoded request body for each POST.
 */
export function requests(service: ReturnType<typeof mockPositionService>) {
  return service
    .posts()
    .map(([path, init]) => [
      path,
      JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as unknown,
    ]);
}

/** Construct the wire selector for a position operation, without including length.
 * @param article - Local reference with independently validated scalar count.
 * @returns Expected scope and document reference sent on the wire.
 */
export function selector(article: PositionRef) {
  const { item, generation, digest } = article;
  return {
    destination: remote,
    epoch: identity.epoch,
    item,
    generation,
    digest,
  };
}
