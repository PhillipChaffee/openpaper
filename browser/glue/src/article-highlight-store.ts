import {
  article_highlight_export,
  article_highlights,
  type HighlightSearch,
} from "../../../target/browser-store/openpaper_browser";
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
export type NoteFormat = "text" | "markdown" | "html" | "json";
export type HighlightAction =
  | { op: "add"; id: string; start: number; end: number; note: string }
  | { op: "edit"; id: string; revision: number; note: string }
  | { op: "remove"; id: string; revision: number };

type Projection = { image: string; highlights: Highlight[] };
type Scope = { db: IDBDatabase; keys: string[]; guard: () => void };
const invalid = "Invalid article highlights";
const collision = "Storage generation changed";
const imageKey = "image";
const show = '{"op":"show"}';
const attempts = 4;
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
function checkText(value: string) {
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
function encode(value: unknown) {
  try {
    checkJson(value);
    const pinned: unknown = structuredClone(value);
    return JSON.stringify(pinned);
  } catch {
    throw Error(invalid);
  }
}

/** Read the image and its generation atomically from the selected namespace.
 * @param scope - Pinned article, database and liveness fence.
 * @param transaction - Optional shared read of this article and its verified library checkpoint.
 * @returns Exact stored image and corresponding generation for Wasm validation.
 */
async function load(scope: Scope, transaction?: IDBTransaction) {
  scope.guard();
  const {
    generation,
    values: [image],
  } = await readCheckpoint(scope.db, scope.keys, [imageKey], transaction);
  scope.guard();
  if (!Number.isSafeInteger(generation) || generation < 0) throw Error(invalid);
  if (generation === 0 && image === undefined) return { generation, image: "" };
  if (generation === 0 || typeof image !== "string" || !image.length)
    throw Error(invalid);
  checkText(image);
  return { generation, image };
}

/** Publish one checked transition and distinguish CAS contention from other failures.
 * @param scope - Fixed replica/article selection and retirement fence.
 * @param generation - Revision of the exact image used for the transition.
 * @param image - Complete opaque replacement, validated by Wasm.
 * @returns Whether the generation comparison succeeded.
 */
async function publish(scope: Scope, generation: number, image: string) {
  scope.guard();
  const fence = { passed: false };
  try {
    await commitRows(scope.db, scope.keys, {
      expected: generation,
      rows: [[imageKey, image]],
      guard: () => {
        scope.guard();
        fence.passed = true;
      },
    });
  } catch (error) {
    if (fence.passed && error instanceof Error && error.message === collision)
      return false;
    throw error;
  }
  scope.guard();
  return true;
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

/** Scan one image using the same storage namespace and decoding checks as edits.
 * @param args - Database, replica, article reference, text, and compiled Wasm query.
 * @returns Validated highlights matching the query in the article's source order.
 */
export async function searchStoredHighlights(
  ...args: [
    db: IDBDatabase,
    binding: Binding,
    ref: HighlightRef,
    text: string,
    search: HighlightSearch,
  ]
) {
  const [db, binding, ref, text, search] = args;
  checkText(text);
  const bindingJson = encode(binding);
  const referenceJson = encode(ref);
  search.select(bindingJson, referenceJson, text, "");
  const saved = await load({
    db,
    keys: namespace(bindingJson, referenceJson),
    guard: () => {},
  });
  return JSON.parse(
    search.select(bindingJson, referenceJson, text, saved.image),
  ) as Highlight[];
}

/** Open the local highlights for one verified plaintext and replica.
 * @param args - Database, complete replica, verified article reference and text, and a live-view fence.
 * @returns Checked reads and guarded, revision-bound atomic mutations.
 */
export function articleHighlightStore(
  ...args: [
    db: IDBDatabase,
    binding: Binding,
    ref: HighlightRef,
    text: string,
    guard: () => void,
  ]
) {
  const [db, binding, ref, text, guard] = args;
  checkText(text);
  const bindingJson = encode(binding);
  const referenceJson = encode(ref);
  const transition = (image: string, action: string) =>
    JSON.parse(
      article_highlights(bindingJson, referenceJson, text, image, action),
    ) as Projection;
  transition("", show);
  const scope = { db, keys: namespace(bindingJson, referenceJson), guard };
  return {
    read: async (transaction?: IDBTransaction) => {
      const saved = await load(scope, transaction);
      guard();
      return transition(saved.image, show).highlights;
    },
    exportNotes: async (title: string, format: NoteFormat): Promise<string> => {
      checkText(title);
      checkText(format);
      const saved = await load(scope);
      guard();
      return article_highlight_export(
        bindingJson,
        referenceJson,
        text,
        saved.image,
        title,
        format,
      );
    },
    change: async (action: HighlightAction) => {
      const encoded = encode(action);
      if (encoded === show) throw Error(invalid);
      for (let attempt = 0; attempt < attempts; attempt++) {
        const saved = await load(scope);
        guard();
        const result = transition(saved.image, encoded);
        const committed = await publish(scope, saved.generation, result.image);
        guard();
        if (committed) return result.highlights;
      }
      throw Error(collision);
    },
  };
}
