import { expect, it } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { initializeStore } from "./web";
import { titleOrder } from "./resources";

await initializeStore({ module_or_path: browserStoreBinary() });
it("orders captured titles through the Rust binding", () => {
  expect(
    Array.from(titleOrder([null, "Zulu", "alpha", "ALPHA", "  "])),
  ).toEqual([2, 3, 1, 0, 4]);
});
