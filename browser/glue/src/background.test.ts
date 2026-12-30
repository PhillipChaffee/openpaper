import { afterEach, expect, it, vi } from "vitest";
import type { openLibrary as open, replay as resume } from "./client";

const { openLibrary, replay, addListener } = vi.hoisted(() => ({
  openLibrary: vi.fn<typeof open>(),
  replay: vi.fn<typeof resume>(),
  addListener: vi.fn<(listener: () => Promise<void>) => void>(),
}));
vi.mock("./client", () => ({
  api: { runtime: { onStartup: { addListener } } },
  openLibrary,
  replay,
}));

/** Import the startup entry and access its synchronously registered listener.
 * @returns Startup callback and an observable database connection.
 */
async function startup() {
  const close = vi.fn();
  const db = { close } as unknown as IDBDatabase;
  openLibrary.mockResolvedValue({ db, library: "library:startup" });
  replay.mockResolvedValue([]);
  vi.resetModules();
  await import("./background");
  const listener = addListener.mock.calls[0]?.[0];
  if (!listener) throw new Error("Missing startup listener");
  return { db, close, listener };
}
afterEach(() => vi.resetAllMocks());

it("registers before opening the library and closes after successful startup replay", async () => {
  const { db, close, listener } = await startup();
  expect(addListener).toHaveBeenCalledOnce();
  expect(openLibrary).not.toHaveBeenCalled();
  expect(replay).not.toHaveBeenCalled();
  await listener();
  expect(openLibrary).toHaveBeenCalledOnce();
  expect(replay).toHaveBeenCalledWith(db);
  expect(close).toHaveBeenCalledOnce();
});

it("closes after a replay failure and leaves the next startup free to retry", async () => {
  const { close, listener } = await startup();
  const failure = new Error("Storage unavailable");
  replay.mockRejectedValueOnce(failure);
  await expect(listener()).rejects.toBe(failure);
  expect(close).toHaveBeenCalledOnce();
  await listener();
  expect(close).toHaveBeenCalledTimes(2);
});

it("does not replay when opening fails before a connection is acquired", async () => {
  const { close, listener } = await startup();
  const failure = new Error("Library unavailable");
  openLibrary.mockRejectedValueOnce(failure);
  await expect(listener()).rejects.toBe(failure);
  expect(replay).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});
