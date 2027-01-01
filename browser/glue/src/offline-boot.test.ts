import "fake-indexeddb/auto";

import { afterEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import { commitRows, openStore, readCheckpoint, readRow } from "./storage";
import { bootOffline, initializeStore } from "./web";

await initializeStore({ module_or_path: browserStoreBinary() });

const scope = ["offline"];
const key = "saved";
const failure = new Error("Registration unavailable");

/**
 * Simulate the reader controls and registration without a browser profile.
 * @param controlled - Whether a worker already serves this document.
 * @param register - Outcome of a registration attempt.
 * @returns Spy for inspecting the requested worker and options.
 */
function stubRegistration(controlled: boolean, register: () => Promise<void>) {
  const attempt = vi.fn(register);
  vi.stubGlobal("document", { querySelector: () => ({}) });
  vi.stubGlobal("navigator", {
    serviceWorker: { controller: controlled ? {} : null, register: attempt },
  });
  return attempt;
}

/**
 * Hold the registration attempt independently of reader startup.
 * @returns Registration stub, start signal and explicit settlement controls.
 */
function deferredRegistration() {
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  let signal!: () => void;
  const started = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return {
    register: () => {
      signal();
      return pending;
    },
    started,
    finish,
    fail,
  };
}

const registrationOptions = { type: "module" };
const workerScript = "./sw.js";

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["successful", () => Promise.resolve()],
  ["rejected", () => Promise.reject(failure)],
  [
    "throwing",
    () => {
      throw failure;
    },
  ],
] as const)(
  "opens a controlled library during %s registration",
  async (_, register) => {
    const attempt = stubRegistration(true, register);
    const db = await bootOffline();
    try {
      expect(db.name).toBe("openpaper");
      expect(attempt).toHaveBeenCalledExactlyOnceWith(
        workerScript,
        registrationOptions,
      );
    } finally {
      db.close();
    }
  },
);

it.each(["finish", "fail"] as const)(
  "opens the existing controlled data before delayed registration can %s",
  async (settle) => {
    const existing = await openStore("openpaper", () => {});
    const { generation } = await readCheckpoint(existing, scope, [key]);
    await commitRows(existing, scope, {
      expected: generation,
      rows: [[key, true]],
    });
    const registration = deferredRegistration();
    const attempt = stubRegistration(true, registration.register);
    const boot = bootOffline();
    try {
      await registration.started;
      const db = await Promise.race([
        boot,
        readRow(existing, scope, key).then(() => undefined),
      ]);
      expect(db).toBeInstanceOf(IDBDatabase);
      expect(await readRow(await boot, scope, key)).toBe(true);
      expect(attempt).toHaveBeenCalledExactlyOnceWith(
        workerScript,
        registrationOptions,
      );
    } finally {
      if (settle === "fail") registration.fail(failure);
      else registration.finish();
      await boot.then(
        (db) => {
          db.close();
        },
        () => {},
      );
      existing.close();
    }
  },
);

it("waits for registration before opening a first installation", async () => {
  const registration = deferredRegistration();
  const attempt = stubRegistration(false, registration.register);
  const witness = await openStore("openpaper", () => {});
  const boot = bootOffline();
  try {
    await registration.started;
    expect(
      await Promise.race([
        boot,
        readRow(witness, scope, key).then(() => undefined),
      ]),
    ).toBeUndefined();
    registration.finish();
    expect((await boot).name).toBe("openpaper");
    expect(attempt).toHaveBeenCalledExactlyOnceWith(
      workerScript,
      registrationOptions,
    );
  } finally {
    registration.finish();
    (await boot).close();
    witness.close();
  }
});

it.each([
  ["rejected", () => Promise.reject(failure)],
  [
    "throwing",
    () => {
      throw failure;
    },
  ],
] as const)(
  "propagates %s registration on first installation",
  async (_, register) => {
    const attempt = stubRegistration(false, register);
    await expect(bootOffline()).rejects.toBe(failure);
    expect(attempt).toHaveBeenCalledExactlyOnceWith(
      workerScript,
      registrationOptions,
    );
  },
);
