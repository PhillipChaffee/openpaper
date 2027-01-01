import { afterEach, expect, it, vi } from "vitest";
import type { Binding } from "./confirmed";
import { folioPreferences, mountListDensity } from "./folio-preferences";

const binding: Binding = {
  local: "local",
  remote: { server: "server", account: "account", library: "library" },
  device: "device",
  epoch: "epoch",
  incarnation: "inc",
  last_sequence: 0,
};
afterEach(() => vi.unstubAllGlobals());
it("keeps the list choice usable across settings replacements when storage is inaccessible", () => {
  vi.stubGlobal("localStorage", undefined);
  const control = () => ({
    checked: false,
    isConnected: true,
    onchange: () => {},
  });
  let checkbox = control();
  const view = { querySelector: () => checkbox } as unknown as HTMLElement;
  mountListDensity(view);
  expect(checkbox.checked).toBe(false);
  checkbox.checked = true;
  checkbox.onchange();
  checkbox = control();
  mountListDensity(view);
  expect(checkbox.checked).toBe(true);
});

it("remembers progress and favorites independently for one confirmed item generation", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  const article = { id: "id", generation: 1 };
  const state = folioPreferences(binding, article);
  expect(state.progress).toBeUndefined();
  state.record(0);
  state.toggle();
  const reload = folioPreferences(binding, article);
  expect(reload.progress).toBe(0);
  expect(reload.favorite).toBe(true);
  reload.record(100);
  state.record(34);
  expect(folioPreferences(binding, article).progress).toBe(100);
  reload.toggle();
  state.toggle();
  expect(folioPreferences(binding, article).favorite).toBe(true);
  reload.record(12);
  expect(reload.progress).toBe(100);
  for (const different of [
    { ...binding, epoch: "other" },
    { ...binding, remote: { ...binding.remote, account: "other" } },
    { ...binding, remote: { ...binding.remote, library: "other" } },
  ])
    expect(folioPreferences(different, article).favorite).toBe(false);
  expect(
    folioPreferences(binding, { ...article, generation: 2 }).progress,
  ).toBeUndefined();
  expect(folioPreferences(binding, { ...article, id: "other" }).favorite).toBe(
    false,
  );
  vi.stubGlobal("localStorage", { getItem: () => "Infinity" });
  expect(folioPreferences(binding, article).progress).toBeUndefined();
});
it("keeps blocked preferences usable for this view", () => {
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw Error();
    },
    setItem: () => {
      throw Error();
    },
  });
  const state = folioPreferences(binding, { id: "article", generation: 3 });
  state.toggle();
  state.record(36);
  expect(state.favorite).toBe(true);
  expect(state.progress).toBe(36);
});
