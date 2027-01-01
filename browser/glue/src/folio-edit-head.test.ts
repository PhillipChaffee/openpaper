import { expect, it } from "vitest";
import { binding } from "./resource-page-fixture";
import {
  db,
  guard,
  queueFolder,
  stage,
  confirm,
  reopen,
} from "./tag-outbox-fixture";
import { checked, folioEditHead } from "./folio-edit-head";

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
  expect(checked(head, "").message).toContain("Library settings");
});
