import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { settingsPicker } from "./saved-library-picker-fixture";
import {
  addSavedLibraryOptions,
  mountLibraryDetails,
} from "./saved-library-picker";

const remote = {
  account: "account:11111111-1111-4111-8111-111111111111",
  server: "server:11111111-1111-4111-8111-111111111111",
  library: "library:11111111-1111-4111-8111-111111111111",
};
const first = { local: remote.library, destination: remote };
const second = {
  local: "library:22222222-2222-4222-8222-222222222222",
  destination: remote,
};
const third = {
  local: "library:11111111-1111-4111-8111-222222111111",
  destination: {
    account: "account:22222222-2222-4222-8222-222222222222",
    server: "server:22222222-2222-4222-8222-222222222222",
    library: "library:11111111-1111-4111-8111-222222111111",
  },
};
beforeEach(() => {
  vi.stubGlobal(
    "Option",
    class {
      constructor(
        public text: string,
        public value: string,
      ) {}
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps compact labels unique for copies and colliding library and local suffixes", () => {
  const { picker, added } = settingsPicker();
  addSavedLibraryOptions(picker as unknown as HTMLSelectElement, [
    first,
    second,
    third,
  ]);
  expect([...added.entries()]).toEqual([
    [first.local, "Library 111111 · 111111 (1)"],
    [second.local, "Library 111111 · 222222"],
    [third.local, "Library 111111 · 111111 (2)"],
  ]);
  expect(picker.value).toBe("");
  const permitted = settingsPicker();
  addSavedLibraryOptions(permitted.picker as unknown as HTMLSelectElement, [
    first,
    second,
  ]);
  expect([...permitted.added.values()]).toEqual([
    "Library 111111 · 111111",
    "Library 111111 · 222222",
  ]);
});

it("reveals only the current full details as text and keeps the disclosure and focus stable during refresh", () => {
  const { picker, details } = settingsPicker();
  const show = mountLibraryDetails(picker as unknown as HTMLSelectElement);
  const markup = "<img src=x onerror=alert(1)>";
  const choice = {
    ...first,
    destination: { ...remote, account: markup },
  };
  expect(details().hidden).toBe(true);
  expect(details().open).toBe(false);
  expect(details().children[0]?.textContent).toBe("Library details");
  show(choice);
  expect(details().hidden).toBe(false);
  expect(details().values()).toEqual([
    markup,
    remote.server,
    remote.library,
    first.local,
  ]);
  details().open = true;
  show(choice);
  expect(details().open).toBe(true);
  show(second);
  expect(details().open).toBe(false);
  expect(details().values()).toEqual([
    remote.account,
    remote.server,
    remote.library,
    second.local,
  ]);
  show();
  expect(details().hidden).toBe(true);
  expect(details().values()).toEqual([]);
  picker.isConnected = false;
  show(third);
  expect(details().hidden).toBe(true);
  expect(details().values()).toEqual([]);
  expect(picker.focus).not.toHaveBeenCalled();
});
