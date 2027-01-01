import type { CapturePlan } from "../../../target/browser-store/openpaper_browser";
import { extensionOutbox } from "./capture-integrity";
import type { NoteAccess, NoteReply } from "./saved-note-dialog";
import { withSavedLibrary } from "./saved-page-library";
import type { Page } from "./saved-page-parts";
import { commitRows, readCheckpoint } from "./storage";

type Identity = {
  library: string;
  capture: string;
  hash: string;
  item: string;
};
type Source = Identity & {
  plan: CapturePlan;
  receipt: Uint8Array;
  generation: number;
};
type Verify<S> = <T>(
  db: IDBDatabase,
  lookup: { capture: string },
  read: (saved: S) => Promise<T>,
) => Promise<T | null>;
export type BodyChecks = {
  live?: () => boolean;
  beforeSnapshot?:
    ((selection: Page["selection"]) => Promise<boolean>) | undefined;
};
type Publication = {
  configuration: readonly string[];
  committedOutbox: number;
};
type ReadBody<S> = (
  db: IDBDatabase,
  saved: S,
  checks?: BodyChecks,
) => Promise<{ page: Page; selection: Page["selection"] } | null>;
type Copy = { page: Page; note: NoteAccess | null };
type Request = { json: string; expected: number | null };
type Stored = {
  image: string | undefined;
  generation: number;
  scope: string[];
};
const show = '{"op":"show"}';
const imageKey = "image";
const surrogate = /[\uD800-\uDFFF]/u;
const maxRevision = 0xffff_ffff;
const noteLimit = 16_384;
const imageLimit = 99_328; // Up to six JSON escape bytes per note byte plus the identity envelope.
const unavailable = { ok: false, reason: "unavailable" } as const;
const invalid = { ok: false, reason: "invalid" } as const;
const stale = { ok: false, reason: "stale" } as const;
const size = { ok: false, reason: "size" } as const;

/** Pin only the action's plain data fields before waiting for storage.
 * @param action - Literal action from the saved-copy controls.
 * @returns Serialized action and its expected revision, or a validation failure.
 */
function request(action: unknown): Request | Extract<NoteReply, { ok: false }> {
  if (
    !action ||
    typeof action !== "object" ||
    Object.getPrototypeOf(action) !== Object.prototype
  )
    return invalid;
  const fields = Object.getOwnPropertyDescriptors(action);
  const keys = Reflect.ownKeys(fields);
  if (
    !keys.every(
      (key) =>
        typeof key === "string" &&
        fields[key]?.enumerable &&
        "value" in fields[key],
    )
  )
    return invalid;
  const op: unknown = fields["op"]?.value;
  if (op === "show")
    return keys.length === 1 ? { json: show, expected: null } : invalid;
  if (op !== "save" && op !== "remove") return invalid;
  const revision: unknown = fields["revision"]?.value;
  if (
    typeof revision !== "number" ||
    !Number.isInteger(revision) ||
    revision < 0 ||
    revision > maxRevision
  )
    return invalid;
  const removeFields = 2;
  if (op === "remove")
    return keys.length === removeFields
      ? { json: JSON.stringify({ op, revision }), expected: revision }
      : invalid;
  if (keys.length !== removeFields + 1) return invalid;
  const note: unknown = fields["note"]?.value;
  if (typeof note !== "string" || surrogate.test(note)) return invalid;
  if (note.length > noteLimit) return size;
  return { json: JSON.stringify({ op, revision, note }), expected: revision };
}

/** Only the absence of both keys denotes a fresh, unwritten note.
 * @param db - Borrowed extension database.
 * @param saved - Original library and capture.
 * @returns Strict storage checkpoint or a rejection for damaged data.
 */
async function checkpoint(db: IDBDatabase, saved: Identity): Promise<Stored> {
  const scope = ["saved-passage-note", saved.library, saved.capture];
  const {
    generation,
    values: [image],
  } = await readCheckpoint(db, scope, [imageKey], undefined, "positive");
  if (generation === 0 && image === undefined)
    return { generation, image, scope };
  if (
    !generation ||
    typeof image !== "string" ||
    !image ||
    image.length > imageLimit ||
    surrogate.test(image)
  )
    throw Error("Invalid stored passage note");
  return { generation, image, scope };
}

type Operation = {
  db: IDBDatabase;
  publication: Publication;
  stored: Stored;
  request: Request;
  current: () => boolean;
};
type Projection = Pick<Extract<NoteReply, { ok: true }>, "note" | "revision">;

/** Project the verified Wasm image and publish an edit against its exact input.
 * @param saved - Live plan, original receipt, and verified publication generation.
 * @param operation - Action with its pinned note checkpoint and navigation guard.
 * @returns Only the note and revision, or the reason the operation failed.
 */
async function apply(saved: Source, operation: Operation): Promise<NoteReply> {
  const { db, stored, request, current, publication } = operation;
  const run = (json: string) =>
    saved.plan.local_passage_note(
      saved.receipt,
      saved.item,
      stored.image ?? "",
      json,
    );
  const old = JSON.parse(run(show)) as Projection;
  if (old.revision !== stored.generation) return unavailable;
  if (request.expected === null)
    return { ok: true, revision: old.revision, note: old.note };
  if (old.revision !== request.expected) return stale;
  let image: string;
  try {
    image = run(request.json);
  } catch (error) {
    return error === "Passage note exceeds the UTF-8 byte limit"
      ? size
      : invalid;
  }
  const next = JSON.parse(image) as Projection;
  if (next.revision !== stored.generation + 1) return unavailable;
  const conflict = Error("Stale passage note revision");
  try {
    await commitRows(db, stored.scope, {
      expected: stored.generation,
      expectedRows: [[imageKey, stored.image]],
      strict: "positive",
      expectedSources: [
        {
          scope: publication.configuration,
          generation: 1,
          rows: [["library", saved.library]],
        },
        {
          scope: [...extensionOutbox, saved.capture],
          generation: publication.committedOutbox,
          rows: [["pending", saved.receipt]],
        },
      ],
      conflict,
      witnessConflict: Error("Saved publication changed"),
      witness: {
        scope: ["library", saved.library],
        generation: saved.generation,
      },
      rows: [[imageKey, image]],
      guard: () => {
        if (!current()) throw Error("Saved page closed");
      },
    });
  } catch (error) {
    return error === conflict ? stale : unavailable;
  }
  return { ok: true, revision: next.revision, note: next.note };
}

/** Bind optional note access to a publication whose body and original selection verify.
 * @param verify - Opens a Wasm plan for the capture's current publication.
 * @param readBody - Checks the entire original body and rechecks publication identity.
 * @param publication - Configuration scope and outbox revision used by the verified reader.
 * @returns A reader that loads the page immediately and reopens storage for each explicit action.
 */
export function savedCopyReader<S extends Source>(
  verify: Verify<S>,
  readBody: ReadBody<S>,
  publication: Publication,
) {
  const bind =
    ({ capture, library, item, hash }: Identity): NoteAccess =>
    async (action, current) => {
      try {
        const pinned = request(action);
        if ("reason" in pinned) return pinned;
        if (!current()) return unavailable;
        const result = await withSavedLibrary(async (db, active) => {
          const live = () => active() && current();
          if (!live()) return unavailable;
          return verify(db, { capture }, async (saved) => {
            if (
              !live() ||
              saved.library !== library ||
              saved.item !== item ||
              saved.hash !== hash
            )
              return unavailable;
            let stored: Stored | undefined;
            const body = await readBody(db, saved, {
              live,
              beforeSnapshot: async (selection) => {
                if (!selection || !live()) return false;
                stored = await checkpoint(db, saved);
                return live();
              },
            });
            if (!body || !stored || !live()) return unavailable;
            return apply(saved, {
              db,
              stored,
              request: pinned,
              current: live,
              publication,
            });
          });
        });
        return current() && result ? result : unavailable;
      } catch {
        return unavailable;
      }
    };
  return (db: IDBDatabase, capture: string): Promise<Copy | null> =>
    verify(db, { capture }, async (saved) => {
      const body = await readBody(db, saved);
      return (
        body && { page: body.page, note: body.selection ? bind(saved) : null }
      );
    });
}
