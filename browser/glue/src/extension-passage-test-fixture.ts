import { selectSavedPassage } from "./extension-passage";

const digestLength = 64;
const hexRadix = 16;
const byteWidth = 2;

export const target = {
  url: "https://example.test/story",
  length: 12,
  blob: "0".repeat(digestLength),
  start: 1,
  end: 4,
};

const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
/** Compute a fixture digest independently of page-side digest timing hooks.
 * @param bytes - Encoded address or projected content.
 * @returns The expected lowercase SHA-256 digest.
 */
export const hash = async (bytes: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await originalDigest("SHA-256", bytes)), (byte) =>
    byte.toString(hexRadix).padStart(byteWidth, "0"),
  ).join("");
/** Supply the pinned address and document lifetime for a fixture gesture.
 * @param value - Previously verified passage target.
 * @returns The outcome of the isolated selection attempt.
 */
export const restore = async (
  value: Parameters<typeof selectSavedPassage>[0],
) => {
  const address =
    (globalThis as Partial<typeof globalThis>).location?.href ?? target.url;
  return selectSavedPassage(value, {
    addressHash: await hash(new TextEncoder().encode(address)),
    timeOrigin: performance.timeOrigin,
    entryId: null,
  });
};
