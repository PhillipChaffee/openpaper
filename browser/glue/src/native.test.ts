import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { stagePage, resumePages, type Draft } from "./extension-capture";
import { sendNative, type NativePort } from "./native";
import { openStore, readRow } from "./storage";
import { capture, initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });
const library = "library:11111111-1111-4111-8111-111111111111";
const outbox = "extension-outbox";
const storeError = "store-error";
const other = "library:22222222-2222-4222-8222-222222222222";
const db = await openStore("desktop-tests", () => {});
const id = await stagePage(
  db,
  { desktop: library },
  {
    url: "https://example.org/native",
    text: "a".repeat(70000),
    file: new Blob(["attachment"]),
  },
);
const draft = (await readRow(db, [outbox, id], "pending")) as Draft;
const intake = await capture(db, draft);
const receipt = JSON.parse(new TextDecoder().decode(intake.receipt)) as {
  version: string;
  payload: { Receipt: Record<string, unknown> };
};
const pending = { version: "v1", status: "pending" };
/** Construct an observable WebExtension port event.
 * @returns Event and listener set.
 */
function event<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    addListener: (fn: (value: T) => void) => listeners.add(fn),
    removeListener: (fn: (value: T) => void) => listeners.delete(fn),
    emit: (value: T) => {
      listeners.forEach((fn) => {
        fn(value);
      });
    },
    listeners,
  };
}
/** Construct a scripted host connection.
 * @param fn - Response for an outgoing frame.
 * @returns A disposable port.
 */
function host(fn: (frame: unknown) => unknown) {
  const onMessage =
    event<
      Parameters<Parameters<NativePort["onMessage"]["addListener"]>[0]>[0]
    >();
  const onDisconnect = event<unknown>();
  const port = {
    onMessage,
    onDisconnect,
    disconnect: vi.fn(),
    postMessage: (frame: unknown) => {
      const reply = fn(frame);
      if (reply === "disconnect") onDisconnect.emit(undefined);
      else if (reply) onMessage.emit(reply);
    },
  };
  return port;
}
it("replays all bounded chunks and recovers the exact committed receipt on a fresh port", async () => {
  const transfer = [
    { version: "v1", status: "unknown" },
    pending,
    pending,
    pending,
    pending,
    receipt,
  ];
  const frames: unknown[] = [];
  const port = host((frame) => {
    frames.push(frame);
    return transfer.shift();
  });
  const bytes = await sendNative(draft, port);
  expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual(receipt);
  expect(frames).toHaveLength(6);
  expect(frames[1]).toEqual(JSON.parse(new TextDecoder().decode(draft.begin)));
  expect(frames[3]).toMatchObject({
    payload: { Capture: { Chunk: { index: 1, bytes: Array(4464).fill(97) } } },
  });
  expect(port.disconnect).toHaveBeenCalledOnce();
  expect(port.onMessage.listeners.size + port.onDisconnect.listeners.size).toBe(
    0,
  );
  for (let trial = 0; trial < 100; trial++) {
    const lost = host((frame) => {
      const command = Object.keys(
        (frame as { payload: { Capture: object } }).payload.Capture,
      )[0];
      return command === "Status"
        ? { version: "v1", status: "unknown" }
        : command === "Commit"
          ? "disconnect"
          : pending;
    });
    await expect(sendNative(draft, lost)).rejects.toThrow(/disconnected/);
    expect(
      await sendNative(
        draft,
        host(() => receipt),
      ),
    ).toEqual(bytes);
  }
});
it("retains the frozen native draft on a missing sender, errors and mismatched acknowledgements", async () => {
  const failed = vi.fn();
  expect(await resumePages(db, failed)).toEqual([]);
  expect(failed).toHaveBeenCalledWith(id, expect.any(Error));
  for (const change of [
    { capture: "capture:22222222-2222-4222-8222-222222222222" },
    { destination: { Local: other } },
    { payload_hash: "0".repeat(64) },
    { item: "bad" },
  ]) {
    const altered = structuredClone(receipt);
    Object.assign(altered.payload.Receipt, change);
    expect(
      await resumePages(db, failed, (d) =>
        sendNative(
          d,
          host(() => altered),
        ),
      ),
    ).toEqual([]);
  }
  for (const status of [
    "wrong-destination",
    "changed-payload",
    "invalid-request",
    storeError,
  ]) {
    await expect(
      sendNative(
        draft,
        host(() => ({ version: "v1", status })),
      ),
    ).rejects.toThrow(status);
  }
  expect(((await readRow(db, [outbox, id], "pending")) as Draft).begin).toEqual(
    draft.begin,
  );
});
it("disconnects silent and throwing ports and removes their listeners", async () => {
  vi.useFakeTimers();
  try {
    const port = host(() => undefined);
    const timeout = expect(sendNative(draft, port)).rejects.toThrow(
      "timed out",
    );
    await vi.advanceTimersByTimeAsync(5000);
    await timeout;
    expect(
      port.onMessage.listeners.size + port.onDisconnect.listeners.size,
    ).toBe(0);
    expect(port.disconnect).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
  await expect(
    sendNative(
      draft,
      host(() => {
        throw new Error("unregistered");
      }),
    ),
  ).rejects.toThrow("unregistered");
});

it("rejects a damaged body and an unexpected commit status without acknowledging", async () => {
  const port = host((frame) => {
    const command = Object.keys(
      (frame as { payload: { Capture: object } }).payload.Capture,
    )[0];
    if (command === "Status") return { version: "v1", status: "unknown" };
    if (command === "Commit") return { version: "v1", status: storeError };
    return pending;
  });
  await expect(
    sendNative({ ...draft, blobs: [new Blob([])] }, port),
  ).rejects.toThrow("Damaged");
  await expect(sendNative(draft, port)).rejects.toThrow(storeError);
  await expect(
    sendNative(
      draft,
      host(() => ({ version: "v2" })),
    ),
  ).rejects.toThrow("invalid response");
});

it("disconnects without sending the next chunk or committing after native consent is revoked", async () => {
  const frames: unknown[] = [];
  const port = host((frame) => {
    frames.push(frame);
    return frames.length === 1 ? { version: "v1", status: "unknown" } : pending;
  });
  const guard = vi
    .fn<() => Promise<void>>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Error("Consent revoked"));
  const failed = vi.fn();
  expect(
    await resumePages(db, failed, (value) => sendNative(value, port, guard)),
  ).toEqual([]);
  expect(failed).toHaveBeenCalledWith(
    id,
    expect.objectContaining({ message: "Consent revoked" }),
  );
  expect(frames).toHaveLength(3);
  expect(frames[2]).toMatchObject({
    payload: { Capture: { Chunk: { index: 0 } } },
  });
  expect(port.disconnect).toHaveBeenCalledOnce();
  expect(await readRow(db, [outbox, id], "pending")).toEqual(draft);
});
