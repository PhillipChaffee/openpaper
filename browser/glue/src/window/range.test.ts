import { readFixture } from "../../../../tests/contracts/read-fixture.mjs";
import { expect, it, vi } from "vitest";
import { sendRange } from "./index";

it("passes wire bytes to the reader channel", () => {
  const postMessage = vi.fn();
  const wire = readFixture("forward.bin");
  sendRange({ postMessage }, wire);
  expect(postMessage).toHaveBeenCalledWith(wire);
});
