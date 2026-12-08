import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { openStore, commitRows } from "./storage";
import { mountAccountPicker } from "./account-picker";

const library = "library:test";
const remote = { server: "server:test", account: "account:test", library };
const operation = "operation:test";
const replica = {
  remote,
  epoch: "epoch",
  device: "device",
  incarnation: "incarnation",
  last_sequence: 1,
};
const binding = JSON.stringify({ local: library, ...replica });
const empty = "library:empty";
/**
 * Seed stored bindings and one queued edit for the selector.
 * @param db - Browser fixture database.
 */
async function seed(db: IDBDatabase) {
  await commitRows(db, ["library", library], {
    expected: 0,
    rows: [
      ["binding", binding],
      ["outbox/" + operation, { destination: remote }],
    ],
  });

  await commitRows(db, ["library", empty], {
    expected: 0,
    rows: [["binding", JSON.stringify({ local: empty, ...replica })]],
  });
  await commitRows(db, ["library", "unbound"], {
    expected: 0,
    rows: [["binding", "null"]],
  });
  await commitRows(db, ["library", "missing"], { expected: 0, rows: [] });
}

it("shows the pending edit only for the account selected in the reader", async () => {
  const db = await openStore("picker", () => {});
  const added = new Map<string, string>();
  const picker = {
    value: "",
    disabled: true,
    onchange: async () => {},
    add(option: { text: string; value: string }) {
      added.set(option.value, option.text);
    },
  };
  const status = { value: "" };
  vi.stubGlobal(
    "Option",
    class {
      constructor(
        public text: string,
        public value: string,
      ) {}
    },
  );
  try {
    await seed(db);
    await mountAccountPicker(db, {
      picker: picker as unknown as HTMLSelectElement,
      status: status as HTMLOutputElement,
    });
    expect(picker.disabled).toBe(false);
    expect(added.get(library)).toContain(remote.account);
    picker.value = library;
    await picker.onchange();
    expect(status.value).toContain(operation);
    const superseded = picker.onchange();
    picker.value = "";
    await picker.onchange();
    await superseded;
    expect(status.value).toBe("");
    picker.value = empty;
    await picker.onchange();
    expect(status.value).toContain("No pending edits");
    await commitRows(db, ["library", library], {
      expected: 1,
      rows: [["binding", "null"]],
    });
    picker.value = library;
    await picker.onchange();
    expect(status.value).toContain("selected destination");
    const staleError = picker.onchange();
    picker.value = empty;
    await picker.onchange();
    await staleError;
    expect(status.value).toContain("No pending edits");
    picker.value = "";
    await picker.onchange();
    expect(status.value).toBe("");
  } finally {
    vi.unstubAllGlobals();
    db.close();
  }
});
