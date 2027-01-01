import {
  isCaptureFolderId,
  isCaptureFolderTitle,
} from "./connected-capture-filing";

export const folderPageSize = 16;
export const folderRequestEvent = "openpaper-folder-options-v1";
export const folderReplyPrefix = "openpaper-folder-options-reply-";
export const folderReplyLimit = 20_480;
export const folderTimeout = 2_000;
export const foldersUnavailable =
  "Folder choices are unavailable. Open the updated reader, allow extension saves and link this tab again.";

const pageFields = 2;
const choiceFields = 2;
type ChoicePage = { choices: { id: string; title: string }[]; more: boolean };

const tagId =
  /^tag:(?!00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const nameLimit = 128;
const encoder = new TextEncoder();

/** Check the exact ordinal and the same literal Unicode name accepted by the reader.
 * @param title - Untrusted label returned for this tag.
 * @param ordinal - Creation position rendered for this request.
 * @returns Whether the label contains only an optional verified-name-shaped prefix and the ordinal.
 */
function validTagTitle(title: unknown, ordinal: string): title is string {
  if (title === ordinal) return true;
  const suffix = " · " + ordinal;
  if (typeof title !== "string" || !title.endsWith(suffix)) return false;
  const name = title.slice(0, -suffix.length);
  return (
    name.length > 0 &&
    name.length <= nameLimit &&
    !/[\p{Cc}\p{Cs}]|^\p{White_Space}|\p{White_Space}$/u.test(name) &&
    encoder.encode(name).length <= nameLimit
  );
}

export const choiceProtocols = {
  Folder: {
    requestEvent: folderRequestEvent,
    replyPrefix: folderReplyPrefix,
    unavailable: foldersUnavailable,
    validId: isCaptureFolderId,
    validTitle: (title: unknown, ordinal: string): title is string =>
      isCaptureFolderTitle(title) &&
      (title === ordinal || title.endsWith(" · " + ordinal)),
  },
  Tag: {
    requestEvent: "openpaper-tag-options-v1",
    replyPrefix: "openpaper-tag-options-reply-",
    unavailable:
      "Tag choices are unavailable. Open the updated reader, allow extension saves and link this tab again.",
    validId: (id: unknown): id is string =>
      typeof id === "string" && tagId.test(id),
    validTitle: validTagTitle,
  },
};
export type ChoiceKind = keyof typeof choiceProtocols;

/** Accept only an exact, nonnegative page boundary with representable ordinals.
 * @param offset - Requested creation-order position.
 * @returns Whether a complete page fits in safe integer arithmetic.
 */
export function validChoiceOffset(offset: unknown): offset is number {
  return (
    typeof offset === "number" &&
    Number.isSafeInteger(offset + folderPageSize) &&
    offset >= 0 &&
    offset % folderPageSize === 0
  );
}

/** Check one bounded page before sending or returning it across the tab boundary.
 * @param value - Untrusted parsed reply or candidate reader projection.
 * @param offset - Original request position for the displayed ordinals.
 * @param kind - Expected entity for this exchange.
 * @returns Only the validated literal choices and continuation flag.
 */
export function checkedChoicePage(
  value: unknown,
  offset: number,
  kind: ChoiceKind,
): ChoicePage {
  const protocol = choiceProtocols[kind];
  const page = value as { choices?: unknown[]; more?: unknown } | null;
  if (
    !page ||
    Object.keys(page).length !== pageFields ||
    !Array.isArray(page.choices) ||
    page.choices.length > folderPageSize ||
    typeof page.more !== "boolean" ||
    (page.more && page.choices.length !== folderPageSize)
  )
    throw Error(protocol.unavailable);
  const ids = new Set<string>();
  const choices = page.choices.map((entry, index) => {
    const choice = entry as { id?: unknown; title?: unknown } | null;
    const ordinal = kind + " " + String(offset + index + 1);
    if (
      !choice ||
      Object.keys(choice).length !== choiceFields ||
      !protocol.validId(choice.id) ||
      ids.has(choice.id) ||
      !protocol.validTitle(choice.title, ordinal)
    )
      throw Error(protocol.unavailable);
    ids.add(choice.id);
    return { id: choice.id, title: choice.title };
  });
  return { choices, more: page.more };
}
