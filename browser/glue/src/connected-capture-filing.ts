const folderId =
  /^folder:(?!00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const titleBytes = 512;
const encoder = new TextEncoder();

/** Match the wire FolderId spelling, excluding reserved nil and maximum UUIDs.
 * @param value - Untrusted folder selection or stored identifier.
 * @returns Whether the exact string can identify a capture destination.
 */
export function isCaptureFolderId(value: unknown): value is `folder:${string}` {
  return typeof value === "string" && folderId.test(value);
}

/** Check a literal local label without trimming or normalizing its stored value.
 * @param value - Display name supplied by the linked reader or local draft.
 * @returns Whether the title is nonblank, control-free Unicode within 512 UTF-8 bytes.
 */
export function isCaptureFolderTitle(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= titleBytes &&
    value.trim().length > 0 &&
    !/[\p{Cc}\p{Cs}]/u.test(value) &&
    encoder.encode(value).length <= titleBytes
  );
}
