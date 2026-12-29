import { beforeEach, expect, it, vi } from "vitest";
import { mountCaptureForm } from "./capture-form";
import {
  discardConnectedCapture,
  readPendingCapture,
  sendConnectedCapture,
  stageConnectedCapture,
} from "./connected-capture";
import { SessionRejected } from "./session";

vi.mock("./connected-capture", () => ({
  discardConnectedCapture: vi.fn(),
  readPendingCapture: vi.fn(),
  sendConnectedCapture: vi.fn(),
  stageConnectedCapture: vi.fn(),
}));

const db = {} as IDBDatabase;
const identity = {
  server: "server",
  account: "reader",
  device: "phone",
  library: "personal",
  epoch: "first",
};
const draft = {
  id: "capture:1",
  title: "Outside the city",
  text: "雪 and café\n\nSecond line.\n",
};
const url = "https://example.test/guide";
const retry = "Retry save";
const saveLabel = "Save to library";
const saved = "Saved to your library.";
const read = vi.mocked(readPendingCapture);
const stage = vi.mocked(stageConnectedCapture);
const send = vi.mocked(sendConnectedCapture);
const discard = vi.mocked(discardConnectedCapture);
beforeEach(() => {
  vi.resetAllMocks();
  read.mockResolvedValue(undefined);
  stage.mockResolvedValue(draft);
  send.mockResolvedValue("item:1");
});

/** Build a selection whose lifetime and in-flight download are controllable.
 * @returns Session controls and the current grant.
 */
function session() {
  const download = { disabled: false, click: vi.fn() };
  const current = vi.fn(() => true);
  const recheck = vi.fn(async () => {});
  const selection = {
    identity,
    current,
    recheck,
    download: download as unknown as HTMLButtonElement,
  };
  return { download, current, recheck, selection };
}

/** Make the same controls and event boundaries as the reader template.
 * @returns Form controls and events observable by the user.
 */
function fixture() {
  const field = () => ({ value: "", readOnly: false });
  const title = field(),
    source = field(),
    text = field(),
    status = field();
  const submit = { disabled: true, textContent: "" };
  const stop = { open: false, hidden: true },
    review = { hidden: true };
  const remove = { disabled: true, onclick: async () => {} };
  const form = {
    reset: vi.fn(() => {
      title.value = source.value = text.value = "";
    }),
    onsubmit: vi.fn<(e: { preventDefault: () => void }) => Promise<void>>(),
  };
  const named = { title, url: source, review, submit, stop, discard: remove };
  const nodes = new Map<string, unknown>(
    Object.entries({ form, textarea: text, output: status }),
  );
  for (const [name, node] of Object.entries(named))
    nodes.set("#capture-" + name, node);
  const panel = {
    open: false,
    hidden: true,
    querySelector: (selector: string) => nodes.get(selector),
  };
  const owner = session();
  const root = panel as unknown as HTMLDetailsElement;
  const start = () => mountCaptureForm(db, root, owner.selection);
  const preventDefault = vi.fn();
  const save = () => form.onsubmit({ preventDefault });
  const inputs = { title, source, text, status, submit, stop, review, remove };
  return { start, form, panel, ...inputs, ...owner, preventDefault, save };
}

it("keeps the body intact, waits for a receipt and refreshes the library once", async () => {
  const ui = fixture();
  await ui.start();
  expect(ui.panel).toMatchObject({ hidden: false, open: false });
  expect(ui.submit.textContent).toBe(saveLabel);
  ui.title.value = "  " + draft.title + " ";
  ui.source.value = " " + url;
  ui.text.value = draft.text;
  await ui.remove.onclick();
  expect(discard).not.toHaveBeenCalled();
  const first = ui.save();
  expect(ui.submit.disabled).toBe(true);
  expect(ui.text.readOnly).toBe(true);
  expect(ui.download.click).not.toHaveBeenCalled();
  await ui.save();
  await first;
  expect(ui.preventDefault).toHaveBeenCalledTimes(2);
  expect(stage).toHaveBeenCalledExactlyOnceWith(
    db,
    expect.objectContaining({ identity }),
    { title: draft.title, text: draft.text, url },
  );
  expect(send).toHaveBeenCalledExactlyOnceWith(db, expect.anything(), draft.id);
  expect(ui.form.reset).toHaveBeenCalledOnce();
  expect(ui.status.value).toBe(saved);
  expect(ui.download.click).toHaveBeenCalledOnce();
  expect(ui.submit.disabled).toBe(false);
  expect(ui.text.readOnly).toBe(false);
});

it("retains editable input on validation and storage failures before a send", async () => {
  const ui = fixture();
  await ui.start();
  ui.title.value = "   ";
  ui.text.value = draft.text;
  await ui.save();
  expect(ui.status.value).toBe("Enter a title.");
  expect(stage).not.toHaveBeenCalled();
  ui.title.value = draft.title;
  stage.mockRejectedValueOnce(Error("Too large")).mockRejectedValueOnce(null);
  await ui.save();
  expect(ui.status.value).toBe("Too large");
  await ui.save();
  expect(ui.status.value).toContain("browser storage");
  expect(ui.text.value).toBe(draft.text);
  expect(ui.text.readOnly).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(ui.stop.hidden).toBe(true);
});

it("freezes the first attempt and only retries its exact ID after a missing receipt", async () => {
  const ui = fixture();
  await ui.start();
  ui.title.value = draft.title;
  ui.text.value = draft.text;
  send.mockRejectedValueOnce(new TypeError("offline"));
  read.mockResolvedValueOnce(draft);
  await ui.save();
  expect(ui.status.value).toContain("Save not confirmed");
  expect(ui.source.value).toBe("");
  expect(ui.submit.textContent).toBe(retry);
  expect(ui.text.readOnly).toBe(true);
  expect(ui.stop.hidden).toBe(false);
  expect(ui.form.reset).not.toHaveBeenCalled();
  ui.text.value = "changed";
  ui.download.disabled = true;
  await ui.save();
  expect(stage).toHaveBeenCalledOnce();
  expect(send.mock.calls.map((call) => call[2])).toEqual([draft.id, draft.id]);
  expect(ui.status.value).toContain("current download");
  expect(ui.download.click).not.toHaveBeenCalled();
  expect(ui.stop.hidden).toBe(true);
});

it("shows an earlier draft without sending and only removes the selected pending copy", async () => {
  const ui = fixture();
  read.mockResolvedValueOnce({ ...draft, url });
  await ui.start();
  expect(ui.panel.open).toBe(true);
  expect(ui.submit.textContent).toBe(retry);
  expect(ui.source.value).toBe(url);
  expect(ui.title.value).toBe(draft.title);
  expect(ui.text.value).toBe(draft.text);
  expect(ui.status.value).toContain("waiting for confirmation");
  expect(ui.remove.disabled).toBe(false);
  discard.mockRejectedValueOnce(Error());
  read.mockResolvedValueOnce({ ...draft, url });
  await ui.remove.onclick();
  expect(ui.status.value).toContain("Could not remove");
  expect(ui.stop.hidden).toBe(false);
  await ui.remove.onclick();
  expect(discard).toHaveBeenLastCalledWith(db, expect.anything(), draft.id);
  expect(ui.status.value).toBe("Pending copy removed.");
  expect(ui.text.value).toBe("");
  expect(ui.remove.disabled).toBe(true);
  expect(ui.download.click).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("requires a session recheck for explicit rejection without clearing the draft", async () => {
  read.mockResolvedValueOnce(draft);
  const ui = fixture();
  await ui.start();
  send.mockRejectedValueOnce(new SessionRejected());
  await ui.save();
  expect(ui.recheck).toHaveBeenCalledOnce();
  expect(ui.form.reset).not.toHaveBeenCalled();
  expect(ui.submit.textContent).toBe(retry);
  expect(ui.download.click).not.toHaveBeenCalled();
});

it("does not turn a completed draft from a second tab into a new submission", async () => {
  const ui = fixture();
  read.mockResolvedValueOnce(draft);
  await ui.start();
  expect(ui.text.value).toBe(draft.text);
  await ui.start();
  expect(ui.panel.open).toBe(false);
  expect(ui.text.value).toBe("");
  expect(ui.submit.textContent).toBe(saveLabel);
  expect(send).not.toHaveBeenCalled();
});

it("keeps saves unavailable on a failed read or a retired selection", async () => {
  const failed = fixture();
  read.mockRejectedValueOnce(Error("unavailable"));
  await failed.start();
  expect(failed.status.value).toContain("Could not open");
  expect(failed.submit.disabled).toBe(true);
  const stale = fixture();
  read.mockResolvedValueOnce(draft);
  const mounting = stale.start();
  stale.current.mockReturnValue(false);
  await mounting;
  expect(stale.panel.hidden).toBe(true);
  expect(stale.text.value).toBe("");
  const old = fixture();
  read.mockResolvedValueOnce(draft);
  await old.start();
  const sending = old.save();
  old.current.mockReturnValue(false);
  await sending;
  await old.save();
  expect(send).toHaveBeenCalledOnce();
  expect(old.download.click).not.toHaveBeenCalled();
  expect(old.form.reset).not.toHaveBeenCalled();
  expect(old.status.value).not.toContain(saved);
});

it("keeps unsent text intact when another tab staged an article first", async () => {
  const ui = fixture();
  await ui.start();
  ui.title.value = "On the road";
  ui.text.value = "My own draft";
  stage.mockRejectedValueOnce(Error());
  read.mockResolvedValueOnce(draft);
  await ui.save();
  expect(ui.review.hidden).toBe(false);
  expect(ui.text.readOnly).toBe(false);
  expect(ui.text.value).toBe("My own draft");
  expect(ui.title.value).toBe("On the road");
  expect(send).not.toHaveBeenCalled();
  await ui.save();
  expect(ui.review.hidden).toBe(true);
  expect(ui.status.value).toBe(saved);
});

it("stops offering a stale retry if a different tab replaces or removes the pending copy", async () => {
  read.mockResolvedValueOnce(draft);
  const ui = fixture();
  await ui.start();
  send.mockRejectedValueOnce(Error());
  read.mockResolvedValueOnce({
    ...draft,
    id: "capture:2",
    title: "New article",
  });
  await ui.save();
  expect(ui.title.value).toBe("New article");
  expect(ui.status.value).toContain("Review this copy");
  discard.mockRejectedValueOnce(Error());
  await ui.remove.onclick();
  expect(discard).toHaveBeenCalledWith(db, expect.anything(), "capture:2");
  expect(ui.status.value).toContain("no longer pending");
  expect(ui.submit.textContent).toBe(saveLabel);
  expect(ui.text.readOnly).toBe(false);
  expect(ui.text.value).toBe("");
});

it.each([true, false])(
  "keeps a frozen article when the browser cannot check it and the selection is current=%s",
  async (active) => {
    const ui = fixture();
    read.mockResolvedValueOnce(draft).mockImplementationOnce(() => {
      ui.current.mockReturnValue(active);
      return Promise.reject(Error());
    });
    await ui.start();
    send.mockRejectedValueOnce(Error());
    await ui.save();
    expect(ui.status.value).toContain(active ? "Could not check" : "Saving…");
    expect(ui.text.value).toBe(draft.text);
    expect(ui.text.readOnly).toBe(true);
  },
);
