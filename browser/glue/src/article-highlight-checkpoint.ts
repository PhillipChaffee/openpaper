import { article_annotation_local } from "../../../target/browser-store/openpaper_browser";
import { confirmedScope, type Binding } from "./confirmed";
import { commitRows, readCheckpoint } from "./storage";

export type HighlightRef = { item: string; generation: number; digest: string };
export type Highlight = {
  id: string;
  revision: number;
  start: number;
  end: number;
  quote: string;
  note: string;
};
export type ArticleInputs = [
  db: IDBDatabase,
  binding: Binding,
  ref: HighlightRef,
  text: string,
  guard: () => void,
];
export type Pair = { image: string; journal: string };
export type StoredArticle = Pair & { generation: number };
type Scope = { db: IDBDatabase; keys: string[]; guard: () => void };
export type ArticleScope = ReturnType<typeof pinArticle>;
type Projection = Pair & { highlights: Highlight[]; token: string | null };
export const collision = "Storage generation changed";
export const invalid = "Invalid article highlights";
export const show = '{"op":"show"}';
const imageKey = "image";
const journalKey = "journal";
const surrogate = /[\uD800-\uDFFF]/u;

/** Check that a string survives Wasm's UTF-8 encoding without replacement.
 * @param value - Candidate text before hashing or transfer to Wasm.
 * @returns Whether the value consists entirely of Unicode scalars.
 */
export function validHighlightText(value: unknown): value is string {
  return typeof value === "string" && !surrogate.test(value);
}

/** Reject strings whose Unicode scalars would change when encoded for Wasm.
 * @param value - Literal text supplied by the reader or local storage.
 */
export function checkText(value: unknown): asserts value is string {
  if (!validHighlightText(value)) throw Error(invalid);
}

/** Preserve JSON field names and values, including invalid inputs for rejection.
 * @param value - Candidate binding, reference or action data.
 */
function checkJson(value: unknown) {
  if (typeof value === "string") {
    checkText(value);
    return;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return;
  if (
    !value ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    throw Error(invalid);
  const fields = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") throw Error(invalid);
    const field = fields[key];
    if (!field?.enumerable || !("value" in field)) throw Error(invalid);
    checkJson(field.value);
  }
}

/** Snapshot plain input data before any asynchronous step or JSON coercion.
 * @param value - Complete caller-owned input object.
 * @returns JSON snapshot whose protocol fields remain subject to Wasm validation.
 */
export function encode(value: unknown) {
  try {
    checkJson(value);
    const pinned: unknown = structuredClone(value);
    return JSON.stringify(pinned);
  } catch {
    throw Error(invalid);
  }
}

/** Derive the storage namespace from the validated and pinned protocol identity.
 * @param bindingJson - Complete replica snapshot previously validated by Wasm.
 * @param referenceJson - Verified reference snapshot for the immutable body.
 * @returns Keys that isolate one article across revisions and replica scopes.
 */
function namespace(bindingJson: string, referenceJson: string) {
  const pinned = JSON.parse(referenceJson) as HighlightRef;
  return [
    "article-highlights-v1",
    ...confirmedScope(JSON.parse(bindingJson) as Binding),
    pinned.item,
    String(pinned.generation),
    pinned.digest,
  ];
}

/** Pin the exact verified plaintext, replica and namespace used by both note stores.
 * @param args - Caller-owned article inputs and session guard.
 * @returns Immutable protocol inputs and a scoped transition over opaque local data.
 */
export function pinArticle(...args: ArticleInputs) {
  const [db, binding, ref, text, guard] = args;
  checkText(text);
  const bindingJson = encode(binding);
  const referenceJson = encode(ref);
  const transition = (pair: Pair, action: string) =>
    JSON.parse(
      article_annotation_local(
        bindingJson,
        referenceJson,
        text,
        pair.image,
        pair.journal,
        action,
      ),
    ) as Projection;
  transition({ image: "", journal: "" }, show);
  return {
    db,
    keys: namespace(bindingJson, referenceJson),
    guard,
    bindingJson,
    referenceJson,
    text,
    transition,
  };
}

/** Read the exact v1 image, optionally including its enrollment metadata in the same snapshot.
 * @param scope - Pinned namespace and liveness fence.
 * @param journalRequired - Include and validate a present journal for any mutation or sync read.
 * @param transaction - Optional shared read of this article and its library checkpoint.
 * @returns Exact stored strings, using the reserved empty string only for absent records.
 */
export async function load(
  scope: Scope,
  journalRequired: boolean,
  transaction?: IDBTransaction,
): Promise<StoredArticle> {
  scope.guard();
  const {
    generation,
    values: [image, journal],
  } = await readCheckpoint(
    scope.db,
    scope.keys,
    journalRequired ? [imageKey, journalKey] : [imageKey],
    transaction,
    true,
  );
  scope.guard();
  if (generation === 0 && image === undefined && journal === undefined)
    return { generation, image: "", journal: "" };
  if (generation === 0 || typeof image !== "string" || !image.length)
    throw Error(invalid);
  checkText(image);
  if (journal !== undefined) {
    checkText(journal);
    if (!journal.length) throw Error(invalid);
  }
  return { generation, image, journal: journal ?? "" };
}

/** Compare the generation and both input rows, then publish the Wasm pair in one durable transaction.
 * @param scope - Fixed article and live session.
 * @param saved - Original storage generation and opaque strings, before Wasm normalization.
 * @param pair - Validated opaque strings. A never-enrolled article has no journal row.
 * @returns Newly committed generation, or null if this exact write lost its comparison.
 */
export async function commitArticle(
  scope: Scope,
  saved: StoredArticle,
  pair: Pair,
) {
  scope.guard();
  const rows: [string, string][] = [[imageKey, pair.image]];
  if (pair.journal) rows.push([journalKey, pair.journal]);
  const conflict = Error(collision);
  try {
    const { revision } = await commitRows(scope.db, scope.keys, {
      expected: saved.generation,
      expectedRows: [
        [imageKey, saved.image || undefined],
        [journalKey, saved.journal || undefined],
      ],
      rows,
      guard: scope.guard,
      conflict,
      strict: true,
    });
    scope.guard();
    return revision;
  } catch (error) {
    if (error !== conflict) throw error;
    scope.guard();
    return null;
  }
}
