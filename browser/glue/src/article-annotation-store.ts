import {
  checkText,
  commitArticle,
  encode,
  invalid,
  load,
  pinArticle,
  show,
  type ArticleInputs,
  type ArticleScope,
  type Pair,
  type StoredArticle,
} from "./article-highlight-checkpoint";
import { isToken } from "./reading-position-store-records";
import { readCheckpoint } from "./storage";

/** An empty journal means never enrolled. A nonempty journal with a null token is paused. */
export type AnnotationCheckpoint = Pair & {
  generation: number;
  token: string | null;
};
type Publication = [
  expected: number,
  token: string,
  next: Pair,
  checkPass?: () => void,
];
type Witness = Pick<AnnotationCheckpoint, "generation" | "token" | "journal">;
type Consent = { op: "enable" | "pause"; token: string };
const pairFields = 2;

/** The displayed storage generation or consent is stale. Read a fresh checkpoint before retrying. */
export class AnnotationCheckpointChanged extends Error {
  constructor() {
    super("Article annotation checkpoint changed");
  }
}

/** Reject coercion and distinguish invalid generation input from contention.
 * @param expected - Storage generation displayed by the caller.
 */
function checkGeneration(expected: number) {
  if (!Number.isSafeInteger(expected) || expected < 0)
    throw Error("Invalid storage generation");
}

/** Require the exact consent action and a canonical v4 token before touching storage.
 * @param action - Caller-owned confirmation.
 * @returns Pinned action in the Rust wire format.
 */
function consentAction(action: Consent) {
  const encoded = encode(action);
  const fields = JSON.parse(encoded) as Partial<Consent>;
  if (
    Object.keys(fields).length !== pairFields ||
    (fields.op !== "enable" && fields.op !== "pause") ||
    !isToken(fields.token)
  )
    throw Error(invalid);
  return encoded;
}

/** Snapshot only the opaque reducer outputs before reading current consent.
 * @param next - Proposed replacement from the caller.
 * @returns Exact wire strings for validation against this store's fixed body and scope.
 */
function proposedPair(next: Pair) {
  const fields = JSON.parse(encode(next)) as Partial<Pair>;
  if (Object.keys(fields).length !== pairFields) throw Error(invalid);
  checkText(fields.image);
  checkText(fields.journal);
  return { image: fields.image, journal: fields.journal };
}

/** Validate the presented checkpoint while retaining its exact source strings for a write.
 * @param scope - Pinned article namespace and live-session guard.
 * @returns Storage input and the checkpoint exposed to callers.
 */
async function current(scope: ArticleScope) {
  const input = await load(scope, true);
  scope.guard();
  const { image, token } = scope.transition(input, show);
  const saved = {
    generation: input.generation,
    image,
    journal: input.journal,
    token,
  };
  return { input, saved };
}

/** Fence a displayed generation and, when supplied, require its enabled token.
 * @param saved - Checkpoint validated within this store.
 * @param expected - Caller generation.
 * @param token - Enabled token independently pinned by the caller.
 */
function requireCurrent(
  saved: Witness | undefined,
  expected: number,
  token?: string,
) {
  if (
    saved?.generation !== expected ||
    (token !== undefined && saved.token !== token)
  )
    throw new AnnotationCheckpointChanged();
}

/** Publish a single validated transition without replaying it on a different generation.
 * @param scope - Fixed database, article and guard.
 * @param input - Exact storage snapshot used to validate the transition.
 * @param result - Local Wasm projection, possibly including derived highlights.
 * @returns Committed checkpoint containing only protocol outputs for sync.
 */
async function commit(
  scope: ArticleScope,
  input: StoredArticle,
  result: Pair & { token: string | null },
) {
  const { image, journal, token } = result;
  const generation = await commitArticle(scope, input, result);
  scope.guard();
  if (generation === null) throw new AnnotationCheckpointChanged();
  return { generation, image, journal, token };
}

/** Resolve the exact enabled state in the Wasm consent transition.
 * @param scope - Article that supplied the validated pair.
 * @param saved - Fully validated current checkpoint.
 * @param encoded - Validated enable or pause action.
 * @returns Replacement pair and derived consent status.
 */
function changeConsent(
  scope: ArticleScope,
  saved: AnnotationCheckpoint,
  encoded: string,
) {
  try {
    return scope.transition(saved, encoded);
  } catch (error) {
    // Valid input and a validated pair leave only a stale consent transition.
    if (error === invalid) throw new AnnotationCheckpointChanged();
    throw error;
  }
}

/** Match the durable journal and revision without loading notes or hashing the article.
 * @param scope - Pinned namespace of a previously validated checkpoint.
 * @param witness - Exact journal previously verified by this store.
 */
async function checkWitness(scope: ArticleScope, witness: Witness) {
  scope.guard();
  const {
    generation,
    values: [journal],
  } = await readCheckpoint(scope.db, scope.keys, ["journal"], undefined, true);
  scope.guard();
  if (generation !== witness.generation)
    throw new AnnotationCheckpointChanged();
  if (journal !== (witness.journal || undefined)) throw Error(invalid);
}

/**
 * Validate both rows against the current enrollment and stage them under both live guards.
 * @param scope - Opening guard and exact storage namespace.
 * @param snapshot - Read and remember the current verified checkpoint.
 * @param publication - Expected generation, enabled token, proposed pair and optional pass fence.
 * @returns The current or newly committed checkpoint.
 */
async function publishPair(
  scope: ArticleScope,
  snapshot: () => ReturnType<typeof current>,
  publication: Publication,
) {
  const [expected, token, next, checkPass] = publication;
  const guard = () => {
    scope.guard();
    checkPass?.();
  };
  checkGeneration(expected);
  checkText(token);
  const pair = proposedPair(next);
  guard();
  const { input, saved } = await snapshot();
  guard();
  requireCurrent(saved, expected, token);
  const validated = scope.transition(pair, show);
  if (validated.token !== token) throw new AnnotationCheckpointChanged();
  if (validated.image === saved.image && validated.journal === saved.journal)
    return saved;
  return commit({ ...scope, guard }, input, validated);
}

/** Open consent and guarded reducer publication for one exact verified article.
 * Enable or resume with a fresh caller-generated lowercase UUIDv4 after
 * confirmation. Pause with the currently enabled token. Both consent and
 * publication compare the displayed generation once. Publication also checks
 * that the proposed image and journal preserve the currently enabled token.
 * A publication can supply a synchronous pass guard checked again in the transaction before writes.
 * Writes compare both stored strings at that generation before advancing it atomically.
 * Repeated checks compare the revision and exact journal after this store has
 * validated the durable pair. A fresh store validates its own pair first.
 * @param args - Database, replica, article reference, immutable text and live selection fence.
 * @returns Atomic reads, exact-generation consent, streaming checks and verified publication.
 * Storage failures, invalid metadata and session retirement reject independently of contention.
 */
export function articleAnnotationStore(...args: ArticleInputs) {
  const scope = pinArticle(...args);
  let witness: Witness | undefined;
  const remember = (saved: AnnotationCheckpoint) => {
    scope.guard();
    witness = {
      generation: saved.generation,
      token: saved.token,
      journal: saved.journal,
    };
    return saved;
  };
  const snapshot = async () => {
    witness = undefined;
    const { input, saved } = await current(scope);
    return { input, saved: remember(saved) };
  };
  const read = async () => (await snapshot()).saved;
  return {
    read,
    consent: async (expected: number, action: Consent) => {
      checkGeneration(expected);
      const encoded = consentAction(action);
      const { input, saved } = await snapshot();
      scope.guard();
      requireCurrent(saved, expected);
      const next = changeConsent(scope, saved, encoded);
      return remember(await commit(scope, input, next));
    },
    check: async (expected: number, token: string) => {
      checkGeneration(expected);
      checkText(token);
      const pinned = witness;
      if (pinned?.generation !== expected) {
        requireCurrent(await read(), expected, token);
      } else {
        await checkWitness(scope, pinned);
        requireCurrent(pinned, expected, token);
        requireCurrent(witness, expected, token);
      }
      scope.guard();
    },
    publish: async (...args: Publication) =>
      remember(await publishPair(scope, snapshot, args)),
  };
}
