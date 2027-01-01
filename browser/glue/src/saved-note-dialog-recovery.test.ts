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

it.each(["save", "remove"] as const)(
  "keeps the editor and current revision through dismissal and repeat activation during %s",
  async (op) => {
    const pending = pendingNote();
    const access = vi
      .fn<NoteAccess>()
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce({ ...stored, revision: 4 })
      .mockReturnValueOnce(pending.result);
    const { ui } = noteFixture(access);
    const keydown = (key: string) => {
      const event = Object.assign(new Event("keydown", { cancelable: true }), {
        key,
      });
      ui("-dialog").dispatchEvent(event);
      return event.defaultPrevented;
    };
    ui("").click();
    expect(keydown("Escape")).toBe(false);
    await Promise.resolve();
    ui("-save").click();
    await Promise.resolve();
    expect(ui("-cancel").textContent).toBe("Done");
    if (op === "remove") ui("-remove").click();
    const activate = ui(op === "save" ? "-save" : "-confirm");
    activate.click();
    expect(keydown("Escape")).toBe(true);
    expect(keydown("c")).toBe(false);
    activate.dispatchEvent(new Event("click"));
    ui("-draft").dispatchEvent(new Event("input"));
    expect(ui("-status").textContent).toBe(
      op === "save" ? "Saving note…" : "Removing note…",
    );
    expect(ui("-cancel").textContent).toBe("Cancel");
    expect(ui("-cancel").disabled).toBe(true);
    ui("-cancel").dispatchEvent(new Event("click"));
    const escape = new Event("cancel", { cancelable: true });
    ui("-dialog").dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(ui("-dialog").open).toBe(true);
    expect(ui("-draft").value).toBe(stored.note);
    expect(access.mock.calls[2]?.[1]()).toBe(true);
    expect(access).toHaveBeenCalledTimes(3);
    pending.resolve({
      ok: true,
      revision: 5,
      note: op === "save" ? stored.note : null,
    });
    await Promise.resolve();
    expect(keydown("Escape")).toBe(false);
    expect(ui("-cancel").disabled).toBe(false);
    expect(ui("-cancel").textContent).toBe("Done");
    expect(ui("-cancel").focus).toHaveBeenCalledTimes(2);
    expect(ui("-draft").value).toBe(op === "save" ? stored.note : "");
  },
);

it("offers a retry and a way out if removing a just-saved note fails", async () => {
  const access = vi
    .fn<NoteAccess>()
    .mockResolvedValueOnce(stored)
    .mockResolvedValueOnce({ ...stored, revision: 4 })
    .mockRejectedValueOnce(Error("unavailable"));
  const { ui } = noteFixture(access);
  ui("").click();
  await Promise.resolve();
  ui("-save").click();
  await Promise.resolve();
  ui("-remove").click();
  ui("-confirm").click();
  ui("-draft").focus.mockClear();
  await Promise.resolve();
  expect(ui("-status").textContent).toMatch(/try again, or copy your draft/i);
  expect(ui("-cancel").textContent).toBe("Cancel");
  expect(ui("-draft").value).toBe(stored.note);
  expect(ui("-draft").focus).toHaveBeenCalled();
  expect(ui("-remove").disabled).toBe(false);
  ui("-cancel").click();
  expect(ui("-dialog").open).toBe(false);
});
