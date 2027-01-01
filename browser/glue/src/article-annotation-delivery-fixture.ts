import "fake-indexeddb/auto";
import { afterEach, vi } from "vitest";
import {
  articleAnnotationStore,
  type AnnotationCheckpoint,
} from "./article-annotation-store";
import { articleHighlightStore } from "./article-highlight-store";
import {
  deliverAnnotations,
  type AnnotationDelivery,
} from "./article-annotation-delivery";
import type {
  AnnotationAssignment,
  AnnotationEntry,
} from "./article-annotation-transport";
import {
  article,
  first,
  changesRoute,
  mockAnnotationService,
  scope,
  setRoute,
} from "./article-annotation-transport-fixture";
import { openStore } from "./storage";

export const localNote = {
  op: "add",
  id: first,
  start: 2,
  end: 4,
  note: "saved on this browser",
} as const;
const connections: IDBDatabase[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Model the server's current rows and conditional revision updates independently of the client.
 * @param selected - Exact scope expected in every verified response.
 * @returns Stateful routes with observable requests and injectable failures.
 */
function articleService(selected: typeof scope) {
  const rows = new Map<string, AnnotationEntry>();
  let revision = 0;
  const save = (row: AnnotationEntry) => {
    revision = Math.max(row.revision, revision);
    rows.set(row.id, row);
  };
  const changes = vi.fn((after: number) => {
    const entries = [...rows.values()]
      .filter((row) => row.revision > after)
      .sort((a, b) => a.revision - b.revision);
    return Response.json({ ...selected, after, entries, more: false });
  });
  const set = vi.fn((assignment: AnnotationAssignment) => {
    const { id, expected_revision, start, end, note } = assignment;
    if ((rows.get(id)?.revision ?? 0) !== expected_revision)
      return new Response(null, { status: 409 });
    const row = {
      id,
      revision: revision + 1,
      start,
      end,
      note,
    } as AnnotationEntry;
    save(row);
    return Response.json({ ...selected, entry: row });
  });
  return { save, changes, set, rows };
}

/** Open independent note and sync stores for one synthetic active reader.
 * @param selectedArticle - Verified body and reference used by both stores and the service.
 * @returns Durable storage, a controllable service and a single-pass entry point.
 */
export async function deliveryFixture(selectedArticle = article) {
  const service = mockAnnotationService();
  const { selected: session, fetcher } = service;
  const db = await openStore(
    "annotation-pass-" + crypto.randomUUID(),
    () => {},
  );
  connections.push(db);
  const args = [
    db,
    session.binding,
    selectedArticle.ref,
    selectedArticle.text,
    session.check,
  ] as const;
  const store = articleAnnotationStore(...args);
  const notes = articleHighlightStore(...args);
  const model = articleService({ ...scope, ...selectedArticle.ref });
  service.post.mockImplementation(() => {
    const [path, init] = fetcher.mock.lastCall ?? [];
    const body = JSON.parse(
      new TextDecoder().decode(init?.body as Uint8Array),
    ) as AnnotationAssignment & { after: number };
    if (path === changesRoute)
      return Promise.resolve(model.changes(body.after));
    if (path !== setRoute) throw Error("Unexpected test route");
    return Promise.resolve(model.set(body));
  });
  const savedNote = async () => {
    const [original] = await notes.read();
    if (!original) throw Error("No saved highlight");
    return original;
  };
  const token = crypto.randomUUID();
  const enable = async () =>
    store.consent((await store.read()).generation, { op: "enable", token });
  const committed = vi.fn<AnnotationDelivery["committed"]>();
  const options = (checkpoint: AnnotationCheckpoint): AnnotationDelivery => ({
    session,
    ...selectedArticle,
    store,
    checkpoint,
    committed,
  });
  const run = async (decision?: AnnotationDelivery["decision"]) =>
    deliverAnnotations({ ...options(await store.read()), decision });
  return {
    db,
    service,
    store,
    notes,
    savedNote,
    model,
    token,
    committed,
    enable,
    options,
    run,
  };
}
