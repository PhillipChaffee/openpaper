import { expect, it, vi } from "vitest";
import { summaryPassages } from "./article-summary-passages";

const text = "🌿 <one>. שלום.";
const node = {} as Node;
const body = { contains: (target: Node) => target === node } as HTMLElement;
const span = vi.fn(
  (start: number, end: number) =>
    ({
      commonAncestorContainer: node,
      toString: () => Array.from(text).slice(start, end).join(""),
    }) as Range,
);

it("resolves ranked Unicode scalar spans to their original literal text", () => {
  const rows = summaryPassages(
    { text, span },
    body,
    Uint32Array.of(9, 14, 0, 8),
  );
  expect(rows.map(({ passage }) => passage)).toEqual([
    { start: 9, end: 14, quote: "שלום." },
    { start: 0, end: 8, quote: "🌿 <one>." },
  ]);
  expect(rows[0]?.range.commonAncestorContainer).toBe(node);
});

it("rejects stale geometry before showing any partial results", () => {
  const result = Uint32Array.of(0, 8);
  expect(() =>
    summaryPassages({ text, span: () => span(1, 8) }, body, result),
  ).toThrow();
  expect(() =>
    summaryPassages(
      { text, span },
      { contains: () => false } as unknown as HTMLElement,
      result,
    ),
  ).toThrow();
  expect(summaryPassages({ text: "", span }, body, new Uint32Array())).toEqual(
    [],
  );
});
