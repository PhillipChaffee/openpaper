/// <reference lib="dom" />

import { openStore, readCheckpoint, commitRows } from "./storage";
import { initializeStore } from "./web";

import { sendNative, type NativePort } from "./native";
import { resumePages } from "./extension-capture";
import {
  requireCaptureConsent,
  type CapturePermission,
} from "./capture-consent";

/**
 * Serialize popup and startup replay while opening a fresh port for native drafts.
 * @param db - Extension-owned database.
 * @param failed - Reports pending captures that need another attempt.
 * @returns Named receipts recovered inside the replay lock.
 */
export function replay(
  db: IDBDatabase,
  failed?: (id: string, error: unknown) => void,
) {
  return navigator.locks.request("openpaper-extension-replay", () =>
    resumePages(db, failed, async (draft) => {
      const guard = () => requireCaptureConsent(api, "desktop");
      await guard();
      return sendNative(
        draft,
        api.runtime.connectNative("org.openpaper.capture"),
        guard,
      );
    }),
  );
}

type TabEvent<Args extends unknown[]> = {
  addListener(listener: (...args: Args) => void): void;
  removeListener(listener: (...args: Args) => void): void;
};
type ExtensionApi = {
  permissions: {
    contains(permission: CapturePermission): Promise<boolean>;
    request(permission: CapturePermission): Promise<boolean>;
    getAll(): Promise<CapturePermission>;
    onRemoved?: {
      addListener(listener: (removed: CapturePermission) => void): void;
    };
  };
  tabs: {
    onActivated: TabEvent<[{ windowId: number; tabId: number }]>;
    onUpdated: TabEvent<[number, { url?: string; status?: string }]>;
    onRemoved: TabEvent<[number]>;
    query(query: {
      active: true;
      currentWindow: true;
    }): Promise<
      { id?: number; windowId?: number; incognito?: boolean; url?: string }[]
    >;
  };
  scripting: {
    executeScript<T, Args extends unknown[] = []>(injection: {
      target: { tabId: number; documentIds?: string[] };
      func: (...args: Args) => T;
      args?: Args;
    }): Promise<{ result?: Awaited<T>; documentId?: string }[]>;
  };
  runtime: {
    connectNative(name: string): NativePort;
    onStartup: { addListener(listener: () => Promise<void>): void };
  };
};
const extensionGlobal = globalThis as typeof globalThis & {
  browser?: ExtensionApi;
  chrome: ExtensionApi;
};
export const api = extensionGlobal.browser ?? extensionGlobal.chrome;

/**
 * Initialize the local store and recover or create its persistent library identity.
 * @returns Open connection owned by the caller and its library ID.
 */
export async function openLibrary() {
  await initializeStore();
  const db = await openStore("openpaper-extension", () => {});
  try {
    const scope = ["extension-configuration"];
    const read = () => readCheckpoint(db, scope, ["library"]);
    const prior = (await read()).values[0] as string | undefined;
    if (prior) return { db, library: prior };
    const library = "library:" + crypto.randomUUID();
    try {
      await commitRows(db, scope, {
        expected: 0,
        rows: [["library", library]],
      });
      return { db, library };
    } catch (error) {
      const winner = (await read()).values[0] as string | undefined;
      if (!winner) throw error;
      return { db, library: winner };
    }
  } catch (error) {
    db.close();
    throw error;
  }
}
