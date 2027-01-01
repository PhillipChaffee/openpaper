import assert from "node:assert/strict";

const sentinel = "Oriole-private-note-72c8";
const note = sentinel + " Compare the second orbit observation <offline>.";

async function openNote(page, expected) {
  const entry = page.getByRole("button", { name: "Passage note", exact: true });
  await entry.waitFor();
  assert.equal(await entry.count(), 1);
  await entry.click();
  const draft = page.getByLabel("Your note", { exact: true });
  await page.locator("#saved-note-draft:read-write").waitFor();
  assert.equal(await draft.inputValue(), expected);
  return draft;
}

async function closeNote(page, name) {
  await page.getByRole("button", { name, exact: true }).click();
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(
    await page.evaluate(() => document.activeElement.id),
    "saved-note",
  );
  assert.equal(await page.locator("#saved-note-draft").inputValue(), "");
}

export async function savePassageNote(page, source) {
  const draft = await openNote(page, "");
  await draft.fill(note);
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await page.getByText("Note saved on this device.", { exact: true }).waitFor();
  await page.emulateMedia({ media: "print" });
  assert.equal(await draft.isVisible(), false);
  await page.emulateMedia({ media: "screen" });
  await closeNote(page, "Done");
  assert.ok(!(await page.content()).includes(sentinel));
  assert.ok(!(await source.content()).includes(sentinel));
}

export async function verifyOfflinePassageNote(page) {
  const draft = await openNote(page, note);
  await draft.fill("Unsaved revision");
  await closeNote(page, "Cancel");
  await openNote(page, note);
  await page.getByRole("button", { name: "Remove note", exact: true }).click();
  await page.getByRole("button", { name: "Keep note", exact: true }).click();
  await closeNote(page, "Cancel");
  await openNote(page, note);
  await page.getByRole("button", { name: "Remove note", exact: true }).click();
  await page
    .getByRole("button", { name: "Remove permanently", exact: true })
    .click();
  await page.getByText("Note removed.", { exact: true }).waitFor();
  await closeNote(page, "Done");
  await page.reload();
  await openNote(page, "");
  assert.equal(
    await page.getByRole("button", { name: "Remove note" }).count(),
    0,
  );
  await closeNote(page, "Cancel");
}
