import { readFixture } from "../../../../tests/contracts/read-fixture.mjs";
import { expect, it, vi } from "vitest";
import { receiveRange } from "./index";

it("delivers binary data to the core", () => {
  const receive = vi.fn();
  const bytes = readFixture("reversed.bin");
  receiveRange(bytes, receive);
  expect(receive).toHaveBeenCalledWith(bytes);
});

it("ignores other channel messages", () => {
  const receive = vi.fn();
  receiveRange("connected", receive);
  expect(receive).not.toHaveBeenCalled();
});
