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
type FolderPage = { choices: { id: string; title: string }[]; more: boolean };

/** Accept only an exact, nonnegative page boundary with representable ordinals.
 * @param offset - Requested creation-order position.
 * @returns Whether a complete page fits in safe integer arithmetic.
 */
export function validFolderOffset(offset: unknown): offset is number {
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
 * @returns Only the validated literal choices and continuation flag.
 */
export function checkedFolderPage(value: unknown, offset: number): FolderPage {
  const page = value as { choices?: unknown[]; more?: unknown } | null;
  if (
    !page ||
    Object.keys(page).length !== pageFields ||
    !Array.isArray(page.choices) ||
    page.choices.length > folderPageSize ||
    typeof page.more !== "boolean" ||
    (page.more && page.choices.length !== folderPageSize)
  )
    throw Error(foldersUnavailable);
  const ids = new Set<string>();
  const choices = page.choices.map((entry, index) => {
    const choice = entry as { id?: unknown; title?: unknown } | null;
    const ordinal = "Folder " + String(offset + index + 1);
    if (
      !choice ||
      Object.keys(choice).length !== choiceFields ||
      !isCaptureFolderId(choice.id) ||
      ids.has(choice.id) ||
      !isCaptureFolderTitle(choice.title) ||
      !(choice.title === ordinal || choice.title.endsWith(" · " + ordinal))
    )
      throw Error(foldersUnavailable);
    ids.add(choice.id);
    return { id: choice.id, title: choice.title };
  });
  return { choices, more: page.more };
}
