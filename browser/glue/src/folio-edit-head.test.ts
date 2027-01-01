import { expect, it, vi } from "vitest";
import { mountAccountPicker, type Controls } from "./account-picker";
import { settingsPicker } from "./saved-library-picker-fixture";
import { binding } from "./resource-page-fixture";
import {
  db,
  guard,
  queueFolder,
  stage,
  confirm,
  reopen,
} from "./tag-outbox-fixture";
import { checked, folioEditHead, pendingEditStatus } from "./folio-edit-head";

vi.mock("./articles", () => ({ showArticles: vi.fn() }));
const read = () => folioEditHead(db, binding, guard);
it("retains the verified command across a reload and reads a later folder only after resolution", async () => {
  expect(await read()).toBeUndefined();
  const pending = await stage();
  await reopen();
  expect(await read()).toEqual(pending);
  await confirm(pending);
  await queueFolder();
  const head = await read();
  expect(head).toBe("folder");
  expect(await pendingEditStatus(db, binding)).toBe(
    "Pending edit operation: Create folder for " + binding.remote.account + ".",
  );
  expect(checked(head, "").message).toContain("Library settings");
});

it("displays a pending tag safely in settings after reloading the exact reservation", async () => {
  const pending = await stage();
  await queueFolder();
  await reopen();
  vi.stubGlobal("Option", vi.fn());
  const status = { value: "" };
  const controls = {
    picker: settingsPicker().picker,
    articles: { replaceChildren: vi.fn() },
    create: {},
    download: {},
    items: {},
    downloadStatus: {},
    status,
  };
  try {
    await mountAccountPicker(db, controls as unknown as Controls, {
      local: binding.local,
      destination: binding.remote,
    });
    expect(status.value).toContain("tag change");
    expect(status.value).not.toContain(pending.operation);
    expect(status.value).not.toContain(binding.remote.account);
    expect(status.value).not.toContain(pending.command.tag);
  } finally {
    vi.unstubAllGlobals();
  }
});
