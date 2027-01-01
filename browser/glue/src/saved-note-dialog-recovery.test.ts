import { expect, it, vi } from "vitest";
import type { NoteAccess } from "./saved-note-dialog";
import { noteFixture, pendingNote } from "./saved-note-dialog-fixture";

const stored = { ok: true, revision: 3, note: "private saved note" } as const;

it.each(["pending", "idle"])(
  "clears the %s dialog before the next paint after a silent URL change",
  async (phase) => {
    const pending = pendingNote();
    const { ui, doc, paint, frames } = noteFixture(() => pending.result, false);
    expect(frames.size).toBe(0);
    ui("").click();
    if (phase === "idle") {
      pending.resolve(stored);
      await Promise.resolve();
    }
    paint();
    expect(ui("-dialog").open).toBe(true);
    expect(ui("-draft").value).toBe(phase === "idle" ? stored.note : "");
    doc.URL = "https://example.invalid/saved-page.html#another";
    paint();
    expect(ui("-dialog").open).toBe(false);
    expect(ui("-draft").value).toBe("");
    expect(ui("").hidden).toBe(true);
    expect(frames.size).toBe(0);
    pending.resolve(stored);
    await Promise.resolve();
    expect(ui("-draft").value).toBe("");
  },
);

it("checks at most once per paint while open on browsers without navigation events", async () => {
  const { ui, frames, paint, cleanup } = noteFixture(
    () => Promise.resolve(stored),
    false,
  );
  ui("").click();
  await Promise.resolve();
  expect(frames.size).toBe(1);
  paint();
  expect(frames.size).toBe(1);
  ui("-cancel").click();
  expect(frames.size).toBe(0);
  ui("").click();
  expect(frames.size).toBe(1);
  cleanup();
  expect(frames.size).toBe(0);
});

it("retries a stale first read with the saved text as the editable draft", async () => {
  const access = vi
    .fn<NoteAccess>()
    .mockResolvedValueOnce({ ok: false, reason: "stale" })
    .mockResolvedValueOnce(stored);
  const { ui } = noteFixture(access);
  ui("").click();
  await Promise.resolve();
  expect(ui("-review").textContent).toBe("Retry opening note");
  expect(ui("-draft").readOnly).toBe(true);
  ui("-review").click();
  await Promise.resolve();
  expect(ui("-draft").value).toBe(stored.note);
  expect(ui("-latest").value).toBe("");
  expect(ui("-comparison").hidden).toBe(true);
  expect(ui("-save").disabled).toBe(false);
  expect(ui("-remove").hidden).toBe(false);
});
