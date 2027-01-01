/// <reference lib="dom" />

import {
  article_title_order,
  article_display_title,
  article_word_ends,
  prepare_resources,
  resource_poll,
  restore_resources,
  search_resources,
  type ResourceSummary,
  valid_replica,
} from "../../../target/browser-store/openpaper_browser";
import { confirmedScope, type Binding } from "./confirmed";
import { commitRows, readCheckpoint } from "./storage";

/**
 * Read the cursor and image at one generation in a V2-only namespace.
 * @param db - Authoritative browser store.
 * @param binding - Selected replica, independent of the server page.
 * @param transaction - Optional shared read of multiple local namespaces.
 * @returns Frozen binding, storage location and the corresponding checkpoint.
 */
async function checkpoint(
  db: IDBDatabase,
  binding: Binding,
  transaction?: IDBTransaction,
) {
  const saved = JSON.stringify(binding);
  if (!valid_replica(binding.local, saved))
    throw new Error("Invalid V2 binding");
  const scope = ["resources-v2", ...confirmedScope(binding)];
  const {
    generation,
    values: [state, cursor],
  } = await readCheckpoint(db, scope, ["state", "cursor"], transaction);
  if (generation === 0 && state === undefined && cursor === undefined)
    return { scope, saved, generation, state: new Uint8Array(), cursor: null };
  if (
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !(state instanceof Uint8Array) ||
    !state.length ||
    typeof cursor !== "string" ||
    !cursor.length
  )
    throw new Error("Incomplete V2 checkpoint");
  return { scope, saved, generation, state, cursor };
}

export { checkpoint as resourceCheckpoint };

type ResourceRequest = {
  binding: Binding;
  expectedGeneration: number;
  expectedCursor: string | null;
  frame: Uint8Array;
};

const pageHalves = 2;

/** A decoded resource page exceeded the local article slots or checkpoint bytes. */
export class ResourceCapacityError extends Error {
  readonly eventCount: number;

  constructor(message: string, eventCount: number) {
    super(message);
    this.eventCount = eventCount;
  }

  /** Narrow the same poll to a smaller prefix of the actual response.
   * @param body - Encoded request for the rejected page.
   * @returns A bounded retry with the original epoch, cursor and legacy limit.
   */
  smallerPoll(body: Uint8Array) {
    const request = JSON.parse(new TextDecoder().decode(body)) as {
      bounded_limit: number;
    };
    const count = Math.floor(
      Math.min(this.eventCount, request.bounded_limit) / pageHalves,
    );
    if (count < 1) throw this;
    request.bounded_limit = count;
    return new TextEncoder().encode(JSON.stringify(request));
  }
}

/** Prepare the page and identify capacity failures from the verifier.
 * @param prior - Stored binding, checkpoint and cursor checked for this request.
 * @param frame - Original bounded response bytes.
 * @returns The prepared checkpoint to commit.
 */
function prepareResourcePage(
  prior: Awaited<ReturnType<typeof checkpoint>>,
  frame: Uint8Array,
) {
  try {
    return prepare_resources(
      prior.saved,
      prior.cursor ?? "",
      prior.state,
      frame,
    );
  } catch (error) {
    if (
      error !== "Resource checkpoint full" &&
      error !== "Resource article slots full"
    )
      throw error;
    const page = JSON.parse(new TextDecoder().decode(frame)) as {
      events: unknown[];
    };
    throw new ResourceCapacityError(error, page.events.length);
  }
}

/**
 * Verify a V2 page and atomically publish its new image and cursor.
 * @param db - Authoritative browser store.
 * @param request - Replica, generation and cursor selected before fetching the frame.
 * @param guard - Optional liveness fence checked immediately before staging the page.
 * @returns Committed storage revision and durability.
 */
export async function applyResourcePage(
  db: IDBDatabase,
  request: ResourceRequest,
  guard?: () => void,
) {
  const { binding, expectedGeneration, expectedCursor, frame } =
    structuredClone(request);
  const prior = await checkpoint(db, binding);
  const { scope, generation, cursor } = prior;
  if (generation !== expectedGeneration || cursor !== expectedCursor)
    throw new Error("V2 checkpoint changed");
  const next = prepareResourcePage(prior, frame);
  try {
    return await commitRows(db, scope, {
      expected: generation,
      ...(guard ? { guard } : {}),
      rows: [
        ["state", next.state],
        ["cursor", next.cursor],
      ],
    });
  } finally {
    next.free();
  }
}

/**
 * Inspect confirmed V2 items without exposing pending bodies.
 * @param db - Authoritative browser store.
 * @param binding - Independently selected replica.
 * @param item - Optional item whose exact plaintext is requested.
 * @returns A checked checkpoint summary and optional confirmed body, generation, word offsets and portable JSON from the same checkpoint.
 */
export async function readResources(
  db: IDBDatabase,
  binding: Binding,
  item?: string,
) {
  const { saved, generation, state, cursor } = await checkpoint(db, binding);
  if (cursor === null)
    return {
      generation,
      cursor,
      position: 0,
      typedPosition: 0,
      highWater: 0,
      items: [],
      text: undefined,
      portable: undefined,
    };
  const view = restore_resources(saved, cursor, state);
  try {
    const text = item === undefined ? undefined : view.text(item);
    const articleGeneration =
      item === undefined ? undefined : view.article_generation(item);
    return {
      generation,
      cursor,
      position: view.position,
      typedPosition: view.typed_position,
      highWater: view.high_water,
      items: view.items,
      text,
      ...(text === undefined
        ? {}
        : { articleGeneration, wordEnds: article_word_ends(text) }),
      portable: item === undefined ? undefined : view.portable_article(item),
    };
  } finally {
    view.free();
  }
}

/**
 * Prepare a bounded V2 changes request without sending it.
 * @param db - Authoritative browser store.
 * @param selection - Replica selected before reading the checkpoint.
 * @returns Encoded request body and the binding, cursor and generation to
 * pass to applyResourcePage with the response frame.
 */
export async function prepareResourcePoll(db: IDBDatabase, selection: Binding) {
  const binding = structuredClone(selection);
  const { saved, generation, state, cursor } = await checkpoint(db, binding);
  return {
    binding,
    expectedGeneration: generation,
    expectedCursor: cursor,
    body: resource_poll(saved, cursor ?? "", state),
  };
}

/**
 * List confirmed item metadata in feed order without returning article text.
 * @param db - Authoritative browser store.
 * @param binding - Independently selected replica.
 * @returns Confirmed article metadata in feed order.
 */
export async function listResourceSummaries(
  db: IDBDatabase,
  binding: Binding,
): Promise<ArticleSummary[]> {
  return (await listResourceSnapshot(db, binding)).summaries;
}

/** Read article metadata and folder identities from one verified checkpoint.
 * @param db - Authoritative browser store.
 * @param binding - Independently selected replica.
 * @param transaction - Optional shared read of metadata alongside local highlights.
 * @returns Confirmed articles and folders in creation order, plus any tags or differing manual order.
 */
export async function listResourceSnapshot(
  db: IDBDatabase,
  binding: Binding,
  transaction?: IDBTransaction,
): Promise<ArticleSnapshot> {
  return resourceSnapshot(await checkpoint(db, binding, transaction));
}

/** Project the same verified resource image used for list reads and new reservations.
 * @param resources - One checkpoint whose generation also guards any dependent write.
 * @returns Article, folder and organization metadata from those exact bytes.
 */
export function resourceSnapshot(
  resources: Awaited<ReturnType<typeof checkpoint>>,
): ArticleSnapshot {
  const { saved, state, cursor } = resources;
  if (cursor === null) return { summaries: [], folders: [] };
  const view = restore_resources(saved, cursor, state);
  try {
    return articleSnapshot(
      takeSummaries(view.summaries()),
      view.folders,
      view.organization,
    );
  } finally {
    view.free();
  }
}

export type ArticleSummary = {
  id: string;
  title: string | null;
  url: string | null;
  lifecycle: "Inbox" | "Archived" | "Trashed";
  generation: number;
  folder: string | null;
  wordCount: number;
  excerpt?: string;
};

export type ArticleOrganization = {
  order: string[];
  tags: string[];
  memberships: { item: string; tag: string; observed: string[] }[];
};

export type ArticleSnapshot = {
  summaries: ArticleSummary[];
  folders: string[];
  /** Absent when manual order is feed order and there are no tags. */
  organization?: ArticleOrganization;
};

/** Copy the organization serialized by the same verified Wasm view as the rows.
 * @param summaries - All confirmed article rows in feed order.
 * @param folders - Confirmed folder IDs in creation order.
 * @param json - Rust's serialized organization projection for the whole library.
 * @returns Plain snapshot, omitting organization when the rows already express it.
 */
function articleSnapshot(
  summaries: ArticleSummary[],
  folders: string[],
  json: string,
): ArticleSnapshot {
  const organization = JSON.parse(json) as ArticleOrganization;
  if (
    organization.tags.length ||
    summaries.some(({ id }, index) => id !== organization.order[index])
  )
    return { summaries, folders, organization };
  return { summaries, folders };
}

/**
 * Order confirmed rows by normalized title, preserving their feed ordinal on ties.
 * @param titles - Captured titles in recorded order, including absent values.
 * @returns Row indices in title order.
 */
export function titleOrder(titles: (string | null)[]) {
  return article_title_order(titles.map((title) => title ?? ""));
}

/**
 * Use the domain's title-presence policy while keeping captured display text literal.
 * @param title - Original nullable title from the confirmed article.
 * @returns Captured title or the untitled display label.
 */
export function displayTitle(title: string | null) {
  return article_display_title(title ?? "");
}

/**
 * Copy confirmed display metadata and release the associated Wasm handles.
 * @param rows - The owned Wasm summaries.
 * @returns Plain display data, preserving feed order.
 */
export function takeSummaries(rows: ResourceSummary[]): ArticleSummary[] {
  try {
    return rows.map(
      ({
        id,
        title,
        url,
        lifecycle,
        generation,
        folder,
        word_count,
        excerpt,
      }): ArticleSummary => {
        if (
          lifecycle !== "Inbox" &&
          lifecycle !== "Archived" &&
          lifecycle !== "Trashed"
        )
          throw Error("Unrecognized article lifecycle");
        return {
          id,
          title: title ?? null,
          url: url ?? null,
          lifecycle,
          generation,
          folder: folder ?? null,
          wordCount: word_count,
          ...(excerpt === undefined ? {} : { excerpt }),
        };
      },
    );
  } finally {
    for (const row of rows) row.free();
  }
}

/**
 * Search the verified articles in one selected V2 checkpoint.
 * @param db - Authoritative browser store.
 * @param binding - Independently selected replica.
 * @param query - Required words or quoted phrases, with optional title, body or source domain selectors.
 * @returns Matching IDs and the complete article snapshot, or undefined for an invalid query.
 */
export async function searchResources(
  db: IDBDatabase,
  binding: Binding,
  query: string,
) {
  const { saved, state, cursor } = await checkpoint(db, binding);
  const result = search_resources(saved, cursor ?? "", state, query);
  if (!result) return undefined;
  try {
    return {
      matches: result.matches,
      ...articleSnapshot(
        takeSummaries(result.summaries),
        result.folders,
        result.organization,
      ),
    };
  } finally {
    result.free();
  }
}
