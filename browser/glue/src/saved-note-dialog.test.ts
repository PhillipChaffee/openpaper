import { expect, it, vi } from "vitest";
import type { NoteAccess, NoteAction } from "./saved-note-dialog";
import { noteFixture, pendingNote } from "./saved-note-dialog-fixture";

const original = { ok: true, revision: 1, note: "first" } as const;
const draft = "<b>literal</b>\nمرحبا";
const body = "-draft";

it("hides the entry without access and waits for an explicit open with access", async () => {
  const unavailable = noteFixture(null);
  unavailable.cleanup();
  expect(unavailable.ui("").hidden).toBe(true);
  const access = vi.fn<NoteAccess>().mockResolvedValue(original);
  const { ui } = noteFixture(access);
  expect(ui("").hidden).toBe(false);
  expect(access).not.toHaveBeenCalled();
  ui("").click();
  await Promise.resolve();
  expect(ui("-dialog").open).toBe(true);
  expect(ui(body).value).toBe(original.note);
  expect(access.mock.calls[0]?.[0]).toEqual({
    op: "show",
  } satisfies NoteAction);
});

it.each([
  "Cancel",
  "Escape",
  "native close",
  "pagehide",
  "hashchange",
  "popstate",
  "cleanup",
  "address",
])(
  "invalidates a pending write on %s before a late reply can restore text",
  async (leave) => {
    const pending = pendingNote();
    const access = vi
      .fn<NoteAccess>()
      .mockResolvedValueOnce(original)
      .mockReturnValueOnce(pending.result);
    const { ui, view, doc, cleanup } = noteFixture(access);
    ui("").click();
    await Promise.resolve();
    ui(body).value = draft;
    ui("-save").click();
    ui("-save").click();
    expect(access).toHaveBeenCalledTimes(2);
    expect(access.mock.calls[1]?.[0]).toEqual({
      op: "save",
      revision: 1,
      note: draft,
    });
    const current = access.mock.calls[1]?.[1];
    expect(current?.()).toBe(true);
    if (leave === "Cancel") ui("-cancel").click();
    else if (leave === "Escape")
      ui("-dialog").dispatchEvent(new Event("cancel", { cancelable: true }));
    else if (leave === "native close") {
      ui("-dialog").close();
      ui("-dialog").dispatchEvent(new Event("close"));
    } else if (leave === "cleanup") cleanup();
    else if (leave === "address") doc.URL += "-changed";
    else view.dispatchEvent(new Event(leave));
    expect(current?.()).toBe(false);
    pending.resolve({ ...original, note: "late" });
    await Promise.resolve();
    expect(ui(body).value).toBe("");
    expect(ui("-dialog").open).toBe(false);
  },
);

it("keeps a newer visit intact if an earlier read resolves after reopening", async () => {
  const older = pendingNote();
  const access = vi
    .fn<NoteAccess>()
    .mockReturnValueOnce(older.result)
    .mockResolvedValueOnce(original);
  const { ui } = noteFixture(access);
  ui("").click();
  ui("-cancel").click();
  expect(ui("").focus).toHaveBeenCalled();
  ui("").click();
  ui("-dialog").dispatchEvent(new Event("close"));
  await Promise.resolve();
  older.resolve({ ...original, note: "stale" });
  await Promise.resolve();
  expect(ui(body).value).toBe(original.note);
});

it("requires a second explicit choice to remove an existing note", async () => {
  const access = vi
    .fn<NoteAccess>()
    .mockResolvedValueOnce(original)
    .mockResolvedValueOnce({ ok: true, revision: 2, note: null });
  const { ui } = noteFixture(access);
  ui("").click();
  await Promise.resolve();
  ui(body).value = draft;
  ui("-remove").click();
  expect(access).toHaveBeenCalledOnce();
  expect(ui("-keep").focus).toHaveBeenCalledOnce();
  ui("-keep").click();
  expect(ui(body).value).toBe(draft);
  ui("-remove").click();
  ui("-confirm").click();
  await Promise.resolve();
  expect(access.mock.calls[1]?.[0]).toEqual({ op: "remove", revision: 1 });
  expect(ui(body).value).toBe("");
  expect(ui("-status").textContent).toMatch(/removed/i);
  expect(ui("-remove").hidden).toBe(true);
});

it("preserves the draft on conflict and requires review before overwriting the latest revision", async () => {
  const access = vi
    .fn<NoteAccess>()
    .mockResolvedValueOnce(original)
    .mockResolvedValueOnce({ ok: false, reason: "stale" })
    .mockResolvedValueOnce({ ...original, revision: 2, note: "elsewhere" })
    .mockResolvedValueOnce({ ...original, revision: 3, note: draft });
  const { ui } = noteFixture(access);
  ui("").click();
  await Promise.resolve();
  ui(body).value = draft;
  ui("-save").click();
  await Promise.resolve();
  ui("-save").click();
  expect(access).toHaveBeenCalledTimes(2);
  ui("-review").click();
  await Promise.resolve();
  expect(ui(body).value).toBe(draft);
  expect(ui("-latest").value).toBe("elsewhere");
  ui("-save").click();
  await Promise.resolve();
  expect(access.mock.calls[3]?.[0]).toEqual({
    op: "save",
    revision: 2,
    note: draft,
  });
  expect(ui("-status").textContent).toMatch(/saved/i);
  expect(ui("-latest").value).toBe("");
  ui("-cancel").click();
  expect(ui(body).value).toBe("");
});

it.each(["invalid", "size", "unavailable"] as const)(
  "allows a revised draft after a %s write failure",
  async (reason) => {
    const access = vi
      .fn<NoteAccess>()
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce({ ok: false, reason });
    const { ui } = noteFixture(access);
    ui("").click();
    await Promise.resolve();
    ui(body).value = draft;
    ui("-save").click();
    await Promise.resolve();
    expect(ui(body).value).toBe(draft);
    expect(ui("-save").disabled).toBe(false);
    expect(ui("-status").textContent).toMatch(/shorten|edit|try again/i);
  },
);

it("offers an explicit retry after an initial read fails and hides removal for a new note", async () => {
  const access = vi
    .fn<NoteAccess>()
    .mockRejectedValueOnce(Error("synthetic"))
    .mockResolvedValueOnce({ ok: true, revision: 0, note: null });
  const { ui } = noteFixture(access);
  ui("").click();
  await Promise.resolve();
  expect(ui("-save").disabled).toBe(true);
  ui("-review").click();
  await Promise.resolve();
  expect(ui(body).value).toBe("");
  expect(ui("-remove").hidden).toBe(true);
});

it("revokes the entry immediately when the navigation API reports a changed address", async () => {
  const { ui, view, doc, cleanup } = noteFixture(
    vi.fn<NoteAccess>().mockResolvedValue(original),
  );
  ui("").click();
  await Promise.resolve();
  view.navigation.dispatchEvent(new Event("currententrychange"));
  expect(ui(body).value).toBe(original.note);
  doc.URL += "-changed";
  view.navigation.dispatchEvent(new Event("currententrychange"));
  expect(ui(body).value).toBe("");
  expect(ui("-dialog").open).toBe(false);
  expect(ui("").hidden).toBe(true);
  cleanup();
});

it("ignores duplicate opens and out-of-order actions while pending or closed", async () => {
  const access = vi.fn<NoteAccess>().mockResolvedValue(original);
  const { ui, cleanup } = noteFixture(access);
  const activate = (suffix: string) =>
    ui(suffix).dispatchEvent(new Event("click"));
  activate("-review");
  ui("").click();
  ui("").click();
  activate("-remove");
  activate("-review");
  activate("-save");
  await Promise.resolve();
  activate("-confirm");
  expect(access).toHaveBeenCalledOnce();
  ui("-cancel").click();
  cleanup();
});

it("keeps the draft through a failed conflict review and a concurrent deletion", async () => {
  const access = vi
    .fn<NoteAccess>()
    .mockResolvedValueOnce(original)
    .mockResolvedValueOnce({ ok: false, reason: "stale" })
    .mockRejectedValueOnce(Error("temporary"))
    .mockResolvedValueOnce({ ok: true, revision: 2, note: null });
  const { ui } = noteFixture(access);
  ui("").click();
  await Promise.resolve();
  ui(body).value = draft;
  ui(body).dispatchEvent(new Event("input"));
  ui("-save").click();
  await Promise.resolve();
  ui(body).dispatchEvent(new Event("input"));
  expect(ui("-status").textContent).toMatch(/changed/i);
  ui("-review").click();
  await Promise.resolve();
  expect(ui(body).value).toBe(draft);
  expect(ui("-save").disabled).toBe(true);
  ui("-review").click();
  await Promise.resolve();
  expect(ui("-status").textContent).toMatch(/removed/i);
  expect(ui(body).value).toBe(draft);
  expect(ui("-save").disabled).toBe(false);
});
