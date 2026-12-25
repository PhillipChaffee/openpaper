import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { displayTitle, titleOrder } from "./resources";

await initializeStore({ module_or_path: browserStoreBinary() });
it("orders captured titles through the Rust binding", () => {
  expect(
    Array.from(titleOrder([null, "Zulu", "alpha", "ALPHA", "  "])),
  ).toEqual([2, 3, 1, 0, 4]);
});

it("uses one title-presence policy for the fallback and title sorting", () => {
  const leadingNel = "\u0085Alpha\uFEFF";
  const leadingBom = "\uFEFFALPHA\u0085";
  const untitled = "Untitled article";
  const titles = ["Zulu", "\uFEFF", "\u0085", leadingNel, leadingBom, null];
  expect(titles.map(displayTitle)).toEqual([
    "Zulu",
    untitled,
    untitled,
    leadingNel,
    leadingBom,
    untitled,
  ]);
  expect(Array.from(titleOrder(titles))).toEqual([3, 4, 0, 1, 2, 5]);
});
