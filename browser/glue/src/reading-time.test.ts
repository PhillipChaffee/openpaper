import { expect, it } from "vitest";
import { readingTime } from "./reading-time";

it("includes a word until its exclusive end and rounds remaining time upward", () => {
  const words = Uint32Array.from(
    { length: 401 },
    (_, index) => (index + 1) * 2,
  );
  expect(readingTime(words, 0)).toBe(
    "Estimated time from here: 3 min (200 words/min)",
  );
  expect(readingTime(words, 1)).toContain("3 min");
  expect(readingTime(words, 2)).toContain("2 min");
  expect(readingTime(words, 402)).toContain("1 min");
  expect(readingTime(words, 801)).toContain("under 1 min");
  expect(readingTime(words, 802)).toContain("0 min");
  expect(readingTime(words, 0)).toContain("3 min");
});

it("offers no estimate for a body with no words", () => {
  expect(readingTime(new Uint32Array(), 0)).toBe(
    "Estimated time from here: No words to estimate",
  );
});
