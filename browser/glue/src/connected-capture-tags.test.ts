import { expect, it } from "vitest";
import {
  captureTagSelection,
  isCaptureTagFiling,
} from "./connected-capture-tags";

const first = {
  id: "tag:01111111-1111-4111-8111-111111111111",
  title: "  📚 ",
};
const last = { id: "tag:aa111111-1111-4111-8111-111111111111", title: "É" };
const key = "tags:" + first.id + "," + last.id;

it("sorts IDs and preserves their literal titles without mutating or retaining the choices", () => {
  const input = [{ ...last }, { ...first }];
  const selection = captureTagSelection(input);
  expect(input).toEqual([last, first]);
  Object.assign(input[0] ?? {}, { id: first.id, title: "changed" });
  expect(selection).toEqual({
    filing: key,
    tagTitles: [first.title, last.title],
  });
  expect(isCaptureTagFiling(key)).toBe(true);
});

it("rejects ambiguous, oversized or malformed selections", () => {
  const extra = Object.assign([first], { unrelated: 0 });
  for (const input of [
    [],
    [first, first],
    Array.from({ length: 65 }, () => first),
    Array<unknown>(1),
    extra,
    [null],
    [{ ...first, extra: true }],
    [{ ...first, id: first.id + "\n" }],
    [{ ...first, id: last.id.toUpperCase() }],
    [{ ...first, id: "tag:00000000-0000-0000-0000-000000000000" }],
    [{ ...first, id: "tag:ffffffff-ffff-ffff-ffff-ffffffffffff" }],
    ...[" ", "\u007f", "\udfff", "é".repeat(257)].map((title) => [
      { ...first, title },
    ]),
  ]) {
    expect(() => captureTagSelection(input as (typeof first)[])).toThrow();
  }
  for (const value of [
    "tags:",
    "tags:" + last.id + "," + first.id,
    key + ",",
    key + "," + last.id,
    first.id,
    null,
  ]) {
    expect(isCaptureTagFiling(value)).toBe(false);
  }
});
