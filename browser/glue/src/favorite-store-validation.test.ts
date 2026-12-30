import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { batchLimit, rowKey } from "./favorite-store-records";
import { initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });
const ref = {
  item: "item:63f09071-8103-4f36-be25-a124a1ff21df",
  generation: 1,
};

it("rejects wrong reference and batch limit types at the storage boundary", () => {
  for (const identity of [
    null,
    { ...ref, extra: true },
    { item: ref.item },
    { ...ref, item: 42 },
    { ...ref, item: ref.item.toUpperCase() },
    { ...ref, item: "item:00000000-0000-0000-0000-000000000000" },
    { ...ref, item: "item:ffffffff-ffff-ffff-ffff-ffffffffffff" },
    { ...ref, generation: "1" },
    { ...ref, generation: NaN },
  ]) {
    expect(() => rowKey(identity as typeof ref)).toThrow();
  }
  for (const limit of ["1", null, NaN, Infinity]) {
    expect(() => batchLimit(limit as number)).toThrow();
  }
  expect(batchLimit(2 ** 32 - 1)).toBe(2 ** 32 - 1);
  expect(rowKey({ ...ref, generation: 2 ** 32 - 1 })).toBe(
    `row/${ref.item}/4294967295`,
  );
});
