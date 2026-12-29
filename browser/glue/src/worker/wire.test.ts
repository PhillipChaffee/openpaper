import { expect, it } from "vitest";
import { loadWireBinary } from "../../../../tests/contracts/wasm-wire.mjs";
import { readFixture } from "../../../../tests/contracts/read-fixture.mjs";
import { maxFrameBytes, type Wire } from "../generated/wire";
import { decodeFrame, initializeWire } from "./index";

await initializeWire({ module_or_path: loadWireBinary() });

it.each(["valid", "invalid"] as const)("checks shared %s frames", (kind) => {
  const fixture = readFixture(`../fixtures/wire/${kind}.ndjson`);
  const frames = new TextDecoder().decode(fixture).trimEnd().split("\n");
  for (const frame of frames) {
    const decoded: Wire["WireMessage"] | undefined = decodeFrame(
      new TextEncoder().encode(frame),
    );
    const expected: unknown = kind === "valid" ? JSON.parse(frame) : undefined;
    expect(decoded).toEqual(expected);
  }
});

it("rejects invalid UTF-8, malformed JSON and oversized frames", () => {
  const invalidByte = 255;
  expect(decodeFrame(Uint8Array.of(invalidByte))).toBeUndefined();
  expect(decodeFrame(new TextEncoder().encode("{"))).toBeUndefined();
  expect(decodeFrame(new Uint8Array(maxFrameBytes + 1))).toBeUndefined();
});
