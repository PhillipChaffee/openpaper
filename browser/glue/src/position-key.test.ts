import { afterEach, expect, it, vi } from "vitest";
import { positionIdentity, positionKey } from "./reading-position";
import type { Binding } from "./confirmed";

const binding: Binding = {
  local: "local",
  remote: { server: "server", account: "account", library: "library" },
  epoch: "epoch",
  device: "device",
  incarnation: "incarnation",
  last_sequence: 0,
};

afterEach(() => vi.unstubAllGlobals());

it("shares the canonical UTF-8 digest without changing the original local key", async () => {
  const text = "😀 e\u0301 repeated\n😀 e\u0301 repeated";
  const digest =
    "0d1960c631cac244c0a8ac6127a04fe274c92edfa03e71baa5e82fa3e898b555";
  const key = `openpaper:browser:position:1:["confirmed","local","server","account","library","epoch","device","incarnation","item","${digest}"]`;
  expect(await positionIdentity(binding, "item", text)).toEqual({
    key,
    digest,
  });
  expect(await positionKey(binding, "item", text)).toBe(key);
  expect(await positionIdentity(binding, "item", text.normalize())).not.toEqual(
    {
      key,
      digest,
    },
  );
});

it("isolates exact plaintext revisions, item identities and every confirmed scope component", async () => {
  const text = "😀 e\u0301 repeated\n😀 e\u0301 repeated";
  const key = await positionKey(binding, "item", text);
  expect(key).toMatch(/:[0-9]+:\[.*[a-f0-9]{64}"\]$/u);
  expect(key).not.toContain(text);
  expect(await positionKey(binding, "item", text)).toBe(key);
  const variants = [
    { ...binding, local: "other" },
    { ...binding, remote: { ...binding.remote, server: "other" } },
    { ...binding, remote: { ...binding.remote, account: "other" } },
    { ...binding, remote: { ...binding.remote, library: "other" } },
    { ...binding, epoch: "other" },
    { ...binding, device: "other" },
    { ...binding, incarnation: "other" },
  ];
  const keys = await Promise.all(
    variants.map((variant) => positionKey(variant, "item", text)),
  );
  expect(
    new Set([
      key,
      ...keys,
      await positionKey(binding, "other", text),
      await positionKey(binding, "item", text + "x"),
    ]).size,
  ).toBe(10);
  expect(
    await positionKey({ ...binding, last_sequence: 100 }, "item", text),
  ).toBe(key);
  vi.stubGlobal("crypto", undefined);
  expect(await positionKey(binding, "item", text)).toBeUndefined();
});
