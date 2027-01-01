import { validate_tag_choice } from "../../../target/browser-store/openpaper_browser";
import type { Wire } from "./generated/wire";

export const tagKey = "pending-tag";
type Command = Wire["LibraryCommand"];
type Removal = Extract<Command, { command: "RemoveTag" }>;
export type TagCommand =
  | Readonly<Extract<Command, { command: "CreateTag" | "AddTag" }>>
  | Readonly<
      Omit<Removal, "observed"> & { observed: Readonly<Removal["observed"]> }
    >;
export type TagIntent = Readonly<{
  command: TagCommand;
  operation: string;
  sequence: number;
}>;
export type PendingTag = TagIntent & Readonly<{ bytes: Uint8Array }>;

const invalid = "Invalid tag edit.";
const maxObservations = 4096;
const maxId = 64;

/** Bound the input before constructing the Wasm tuple. Rust validates each ID.
 * @param value - Untrusted identifier from a command or marker.
 * @returns A primitive string, without implicit conversions.
 */
function identifier(value: unknown) {
  if (typeof value !== "string" || value.length > maxId) throw Error(invalid);
  return value;
}

/** Only copy named protocol fields, rejecting hidden metadata and sparse arrays.
 * @param raw - Untrusted choice or stored marker.
 * @param names - Complete set of expected own fields.
 */
function fields(raw: object, names: string[]) {
  if (
    Array.isArray(raw) ||
    Reflect.ownKeys(raw).length !== names.length ||
    !names.every((name) => Object.hasOwn(raw, name))
  )
    throw Error(invalid);
}

/** Copy a dense array before any caller can change its membership.
 * @param raw - Candidate observed additions in service order.
 * @returns Bounded independent observations for the Rust parser.
 */
function observations(raw: unknown) {
  if (
    !Array.isArray(raw) ||
    raw.length > maxObservations ||
    Reflect.ownKeys(raw).length !== raw.length + 1
  )
    throw Error(invalid);
  const count = raw.length;
  const copy: string[] = [];
  for (let index = 0; index < count; index++) {
    if (!Object.hasOwn(raw, index)) throw Error(invalid);
    copy.push(identifier(raw[index]));
  }
  return copy;
}

/** Copy only the three supported commands into plain data for serialization.
 * @param raw - Untrusted action or marker command.
 * @returns A detached command whose IDs still require Wasm validation.
 */
function copyCommand(raw: unknown): TagCommand {
  if (!raw || typeof raw !== "object" || !("command" in raw) || !("tag" in raw))
    throw Error(invalid);
  const { command } = raw;
  const tag = identifier(raw.tag);
  if (command === "CreateTag") {
    fields(raw, ["command", "tag"]);
    return { command, tag };
  }
  if (!("item" in raw)) throw Error(invalid);
  const item = identifier(raw.item);
  if (command === "AddTag" && "membership" in raw) {
    fields(raw, ["command", "item", "tag", "membership"]);
    return { command, item, tag, membership: identifier(raw.membership) };
  }
  if (command === "RemoveTag" && "observed" in raw) {
    fields(raw, ["command", "item", "tag", "observed"]);
    return { command, item, tag, observed: observations(raw.observed) };
  }
  throw Error(invalid);
}

/** Pin and validate the explicit selection before accessing a session or store.
 * @param raw - A tag creation or one article membership change.
 * @param operation - Original operation ID for an explicit retry.
 * @returns A detached command checked by the Rust protocol parser.
 */
export function tagChoice(raw: unknown, operation?: string): TagCommand {
  const command = copyCommand(raw);
  const retry = operation === undefined ? null : identifier(operation);
  validate_tag_choice(JSON.stringify([command, retry]));
  return command;
}

/** Decode only a complete, unambiguous reservation marker.
 * @param raw - IndexedDB row in the selected library.
 * @returns Original command and allocated operation identity.
 */
export function tagIntent(raw: unknown): TagIntent {
  const data = raw as Partial<TagIntent> | null;
  if (
    !data ||
    typeof data.sequence !== "number" ||
    !Number.isSafeInteger(data.sequence)
  )
    throw Error(invalid);
  fields(data, ["command", "operation", "sequence"]);
  const operation = identifier(data.operation);
  return {
    command: tagChoice(data.command, operation),
    operation,
    sequence: data.sequence,
  };
}
