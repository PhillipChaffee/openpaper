import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  folderRecovery,
  resetFolders,
  type FolderControls,
} from "./folder-recovery";
import {
  confirmFolder,
  readPendingFolder,
  type PendingFolder,
} from "./folder-outbox";
import { currentSession, csrfFor } from "./session";

vi.mock("./session", () => ({
  currentSession: vi.fn(),
  csrfFor: vi.fn(),
  SessionRejected: class extends Error {},
}));
vi.mock("./folder-outbox", () => ({
  readPendingFolder: vi.fn(),
  confirmFolder: vi.fn(),
}));

const db = {} as IDBDatabase;
const remote = { server: "service", account: "reader", library: "library" };
const identity = { ...remote, device: "phone", epoch: "current" };
const binding = {
  local: "local",
  remote,
  device: identity.device,
  epoch: identity.epoch,
  incarnation: "here",
  last_sequence: 2,
};
const first: PendingFolder = {
  folder: "one",
  operation: "z",
  sequence: 1,
  bytes: Uint8Array.of(240, 2, 1, 6),
};
const second: PendingFolder = {
  folder: "two",
  operation: "a",
  sequence: 2,
  bytes: Uint8Array.of(0, 255),
};
const read = vi.mocked(readPendingFolder);
const confirm = vi.mocked(confirmFolder);
const post = vi.fn<typeof fetch>();
const token = "synthetic";
const retry = "Send it again";
const changed = "The queue changed";
const privateError = "internal diagnostic";
const ready = "Folder change 1 is ready to send.";

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", post);
  vi.mocked(currentSession).mockResolvedValue(identity);
  vi.mocked(csrfFor).mockReturnValue(token);
  read.mockResolvedValue(first);
  confirm.mockResolvedValue("Accepted");
});
afterEach(() => vi.unstubAllGlobals());

/** Connect the production transport to controlled service replies and an in-memory view.
 * @returns Observable controls and callbacks for one mounted selection.
 */
async function setup() {
  const panel = { hidden: false, isConnected: true };
  const send = {
    ownerDocument: { activeElement: null as unknown, body: {} },
    focus: vi.fn(),
    onclick: null as (() => Promise<void>) | null,
    hidden: false,
    disabled: true,
  };
  const status = { textContent: "", focus: vi.fn() };
  const controls = { panel, send, status } as unknown as FolderControls;
  const view = {
    binding,
    identity,
    refresh: vi.fn(() => Promise.resolve()),
    recheck: vi.fn(() => Promise.resolve()),
    download: vi.fn(() => Promise.resolve(true)),
    active: vi.fn(() => true),
  };
  const inspect = folderRecovery(db, controls, view);
  await inspect();
  return { panel, send, status, inspect, view, controls };
}

it("hides recovery for an empty queue and refuses to send an unverifiable entry", async () => {
  read.mockResolvedValueOnce(undefined);
  const { panel, send, inspect, status, controls } = await setup();
  expect(panel.hidden).toBe(true);
  read.mockRejectedValueOnce(Error(privateError));
  await inspect();
  expect(panel.hidden).toBe(false);
  expect(send.hidden).toBe(true);
  expect(status.textContent).toContain("Could not verify");
  expect(status.textContent).not.toContain(privateError);
  await inspect();
  expect(status.textContent).toBe(ready);
  expect(send.disabled).toBe(false);
  resetFolders(controls);
  expect(send.disabled).toBe(true);
  expect(send.onclick).toBeNull();
  expect(status.textContent).toBe("");
  expect(panel.hidden).toBe(true);
  expect(post).not.toHaveBeenCalled();
});

it("retries the same raw frame after a lost response, without draining the queue", async () => {
  const { send, status, view } = await setup();
  expect(post).not.toHaveBeenCalled();
  post.mockRejectedValueOnce(Error(privateError));
  await send.onclick?.();
  expect(status.textContent).toContain(retry);
  expect(confirm).not.toHaveBeenCalled();
  const reply = Uint8Array.of(2, 0, 1);
  read.mockResolvedValueOnce(first).mockResolvedValue(second);
  post.mockResolvedValueOnce(new Response(reply));
  await send.onclick?.();
  expect(post).toHaveBeenCalledTimes(2);
  for (const [url, options] of post.mock.calls) {
    expect(url).toBe("/v1/mutations");
    expect(options).toMatchObject({
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
      body: first.bytes,
    });
    expect(options?.body).not.toBe(first.bytes);
  }
  expect(confirm.mock.calls[0]?.[2]).toMatchObject({
    operation: first.operation,
    replyBytes: reply,
  });
  expect(status.textContent).toBe("Folder change 2 is ready to send.");
  expect(view.download).toHaveBeenCalledOnce();
  expect(view.refresh).toHaveBeenCalledOnce();
});

it("requires a fresh click if another tab advanced the queue or retired its final entry", async () => {
  const { send, status, view } = await setup();
  const stale = send.onclick;
  read.mockResolvedValue(second);
  await stale?.();
  expect(status.textContent).toContain(changed);
  expect(status.textContent).toContain("change 2");
  await stale?.();
  expect(view.refresh).toHaveBeenCalledOnce();
  read.mockResolvedValue(undefined);
  await send.onclick?.();
  expect(send.hidden).toBe(true);
  expect(status.textContent).toContain(changed);
  expect(post).not.toHaveBeenCalled();
});

it.each([true, false])(
  "shows receipt status when the subsequent feed completes %s",
  async (complete) => {
    const { send, status, view } = await setup();
    view.download.mockResolvedValueOnce(complete);
    read.mockResolvedValueOnce(first).mockResolvedValue(undefined);
    post.mockResolvedValueOnce(new Response("reply"));
    confirm.mockResolvedValueOnce("NoOp");
    await send.onclick?.();
    expect(status.textContent).toContain(
      complete ? "Folder saved." : "Download again",
    );
    expect(send.onclick).toBeNull();
    expect(send.hidden).toBe(true);
  },
);

it("retains the request after a wrong status, unexpected body or session rejection", async () => {
  const { send, view, status } = await setup();
  post
    .mockResolvedValueOnce(new Response("pending", { status: 202 }))
    .mockResolvedValueOnce(new Response(new Uint8Array(4097)))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  for (let count = 0; count < 3; count++) {
    await send.onclick?.();
    expect(status.textContent).toContain(retry);
    expect(send.disabled).toBe(false);
  }
  expect(view.recheck).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
  expect(view.download).not.toHaveBeenCalled();
});

it("prevents overlapping sends, and a late acknowledgement cannot repaint a new account", async () => {
  const { panel, view, inspect, send, status } = await setup();
  let release = () => {};
  let started = () => {};
  const confirming = new Promise<void>((resolve) => {
    started = resolve;
  });
  post.mockResolvedValueOnce(new Response("reply"));
  confirm.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => {
          resolve("Accepted");
        };
        started();
      }),
  );
  const click = send.onclick;
  const sent = click?.();
  await confirming;
  expect(send.disabled).toBe(true);
  await click?.();
  await inspect();
  expect(post).toHaveBeenCalledOnce();
  panel.isConnected = false;
  view.active.mockReturnValue(false);
  status.textContent = "New selection";
  release();
  await sent;
  expect(status.textContent).toBe("New selection");
  expect(view.refresh).not.toHaveBeenCalled();
  expect(view.download).not.toHaveBeenCalled();
});

it.each([false, true])(
  "retires outdated queue snapshots with failure %s",
  async (failed) => {
    const { inspect, status } = await setup();
    let finish = () => {};
    read.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = () => {
            if (failed) reject(Error(privateError));
            else resolve(second);
          };
        }),
    );
    const stale = inspect();
    await inspect();
    finish();
    await stale;
    expect(status.textContent).toBe(ready);
  },
);

it("restores keyboard focus after sending without stealing it from another control", async () => {
  const { send, status, inspect } = await setup();
  const doc = send.ownerDocument;
  doc.activeElement = send;
  await inspect();
  expect(send.focus).toHaveBeenCalledOnce();
  read.mockRejectedValueOnce(Error(privateError));
  await inspect();
  expect(status.focus).toHaveBeenCalledOnce();
  doc.activeElement = doc.body;
  await inspect();
  doc.activeElement = send;
  read.mockImplementationOnce(async () => {
    doc.activeElement = {};
    return Promise.resolve(first);
  });
  await inspect();
  expect(send.focus).toHaveBeenCalledOnce();
  doc.activeElement = send;
  read.mockResolvedValueOnce(first).mockResolvedValue(undefined);
  post.mockResolvedValueOnce(new Response("reply"));
  await send.onclick?.();
  expect(status.focus).toHaveBeenCalledTimes(2);
});

it("will not submit on the wrong grant or after the selected device changes", async () => {
  const { send, status, view } = await setup();
  vi.mocked(currentSession).mockResolvedValueOnce({
    ...identity,
    library: "other",
  });
  await send.onclick?.();
  expect(view.recheck).toHaveBeenCalledOnce();
  view.recheck.mockRejectedValueOnce(Error(privateError));
  vi.mocked(currentSession).mockResolvedValueOnce(null);
  await send.onclick?.();
  expect(status.textContent).toContain(retry);
  read.mockImplementationOnce(async () => {
    vi.mocked(csrfFor).mockReturnValue(undefined);
    return Promise.resolve(first);
  });
  await send.onclick?.();
  expect(post).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
});
