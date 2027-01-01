import type { LocalPageReader } from "../../../target/browser-store/openpaper_browser";

type Selection = { start: number; end: number };
export type Details = {
  title: string | null;
  url: string;
  selection: Selection | null;
};
export type Page = Details & {
  text: string;
  parts?: {
    index: number;
    count: number;
    passage: number | null;
    open: (index: number) => Promise<Page>;
  };
};
type Point = { byte: number; units: number };
type Block = { end: Point; line: Point | null; startsWithLF: boolean };
const origin = { byte: 0, units: 0 };
const blockLimit = 65536;
const partSize = 524288;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const leadMask = 0xc0;
const continuation = 0x80;
const threeByteLead = 0xe0;
const fourByteLead = 0xf0;
const lineFeed = 0x0a;
const scalarWidths = { ascii: 1, short: 2, medium: 3, long: 4 };

const readSlice = async (blob: Blob, start: number, end: number) => {
  const bytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
  if (bytes.length !== end - start) throw Error("Incomplete page slice");
  return bytes;
};

// A slice may end inside its last scalar. The next slice starts at that
// scalar's lead byte. The reader rejects all malformed complete sequences.
const completeLength = (bytes: Uint8Array) => {
  let lead = bytes.length - 1;
  while (lead > 0 && ((bytes[lead] ?? 0) & leadMask) === continuation) lead--;
  const byte = bytes[lead] ?? 0;
  const width =
    byte < leadMask
      ? scalarWidths.ascii
      : byte < threeByteLead
        ? scalarWidths.short
        : byte < fourByteLead
          ? scalarWidths.medium
          : scalarWidths.long;
  return lead + width > bytes.length ? lead : bytes.length;
};

const checkCurrent = (current?: () => boolean) => {
  if (current && !current()) throw Error("Saved page closed");
};

const scan = async (
  blob: Blob,
  reader: LocalPageReader,
  current?: () => boolean,
) => {
  const blocks: Block[] = [];
  let start = origin;
  while (start.byte < blob.size) {
    checkCurrent(current);
    const limit = Math.min(blob.size, start.byte + blockLimit);
    const raw = await readSlice(blob, start.byte, limit);
    checkCurrent(current);
    const bytes =
      limit === blob.size ? raw : raw.subarray(0, completeLength(raw));
    const units = reader.update(bytes);
    const text = decoder.decode(bytes);
    if (units !== start.units + text.length)
      throw Error("Inconsistent page length");
    const end = { byte: start.byte + bytes.length, units };
    const newline = bytes.lastIndexOf(lineFeed);
    const line =
      newline < 0
        ? null
        : {
            byte: start.byte + newline + 1,
            units: start.units + text.lastIndexOf("\n") + 1,
          };
    blocks.push({ end, line, startsWithLF: bytes[0] === lineFeed });
    start = end;
  }
  return blocks;
};

const crosses = (point: Point, range: Selection | null) =>
  range !== null && range.start < point.units && point.units < range.end;

const boundaries = (
  blocks: Block[],
  size: number,
  selected: Selection | null,
) => {
  const starts = [origin];
  let previous = origin;
  for (const [index, { end, line }] of blocks.entries()) {
    if (size - previous.byte <= partSize + blockLimit) break;
    if (end.byte - previous.byte <= partSize - blockLimit) continue;
    const next = blocks[index + 1];
    const fallback = next?.startsWithLF
      ? { byte: end.byte + 1, units: end.units + 1 }
      : end;
    const cut = [line, next?.line, fallback].find(
      (point) =>
        point &&
        point.byte - previous.byte >= partSize - blockLimit &&
        size - point.byte >= blockLimit &&
        !crosses(point, selected),
    );
    if (cut) {
      starts.push(cut);
      previous = cut;
    }
  }
  return starts;
};

const openPages = (blob: Blob, starts: Point[], details: Details) => {
  const { title, url, selection } = details;
  const passage =
    selection &&
    starts.reduce(
      (part, point, i) => (point.units <= selection.start ? i : part),
      0,
    );
  const open = async (index: number): Promise<Page> => {
    const start = Number.isSafeInteger(index) && starts[index];
    if (!start) throw RangeError("Unknown saved page part");
    const text = decoder.decode(
      await readSlice(blob, start.byte, starts[index + 1]?.byte ?? blob.size),
    );
    const local =
      selection && passage === index
        ? {
            start: selection.start - start.units,
            end: selection.end - start.units,
          }
        : null;
    const page = { title, url, text, selection: local };
    return starts.length === 1
      ? page
      : { ...page, parts: { index, count: starts.length, passage, open } };
  };
  return open(passage ?? 0);
};

/** Verify every block before indexing and opening an immutable part.
 * @param args - Committed blob, owned verifier, metadata parser and optional liveness check between blocks. The verifier is consumed by finish or freed when reading stops.
 * @returns The selected part, or the first part when there is no saved selection.
 */
export async function readLongPage(
  ...args: [
    blob: Blob,
    reader: LocalPageReader,
    parse: (raw: string, units: number) => Details | null,
    current?: (() => boolean) | undefined,
  ]
) {
  const [blob, reader, parse, current] = args;
  let blocks: Block[];
  try {
    blocks = await scan(blob, reader, current);
    checkCurrent(current);
  } catch (error) {
    reader.free();
    throw error;
  }
  const details = parse(reader.finish(), blocks.at(-1)?.end.units ?? 0);
  return (
    details &&
    openPages(blob, boundaries(blocks, blob.size, details.selection), details)
  );
}
