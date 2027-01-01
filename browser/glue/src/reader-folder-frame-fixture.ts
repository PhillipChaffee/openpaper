import { vi } from "vitest";
import { binding } from "./resource-page-fixture";
import type { readerChoiceSource } from "./reader-folder-source";
import { mountReceiver } from "./reader-receiver";
import {
  folderReplyPrefix,
  folderRequestEvent,
} from "./linked-folder-protocol";

const { runInNewContext } = await vi.importActual<{
  runInNewContext: (
    source: string,
    globals: Record<string, unknown>,
  ) => unknown;
}>("node:vm");

export type Injection = {
  target: { tabId: number; documentIds?: string[] };
  func: (...args: unknown[]) => unknown;
  args?: unknown[];
};
/** Execute the actual injected function with fresh globals and only its serialized arguments.
 * @param call - Browser script request from the test extension.
 * @returns The isolated function result.
 */
export const serialized = (call: Injection) => {
  const source = "(" + call.func.toString() + ")";
  const isolated = runInNewContext(source, {
    window,
    location,
    document,
    crypto,
    Date,
    CustomEvent,
    setTimeout,
    clearTimeout,
  }) as (...args: unknown[]) => unknown;
  return isolated(...(call.args ?? []));
};

/** Hold a synthetic folder reply or start notification for a race test.
 * @returns A promise with an explicit release point.
 */
export function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((release) => {
    resolve = release;
  });
  return { resolve, promise };
}

/** Observe the actual data published to the reader panel for every requested ticket.
 * @param panel - Synthetic opted-in reader panel.
 * @returns Replies in dispatch order, including empty rejections.
 */
export function observeFolderReplies(panel: EventTarget) {
  const replies: unknown[] = [];
  panel.addEventListener(folderRequestEvent, (event) => {
    const { ticket } = JSON.parse((event as CustomEvent<string>).detail) as {
      ticket: string;
    };
    panel.addEventListener(folderReplyPrefix + ticket, (answer) => {
      replies.push((answer as CustomEvent<unknown>).detail);
    });
  });
  return replies;
}

export const origin = "https://reader.example.test";
export const identity = {
  ...binding.remote,
  device: binding.device,
  epoch: binding.epoch,
};
export const choice = {
  id: "folder:11111111-1111-4111-8111-111111111111",
  title: "研究 · Folder 1",
};
export const page = { choices: [choice], more: false };

/** Mount a registered reader and execute each injected function in a fresh isolated global.
 * @returns The synthetic reader's opt-in, observable folder source and panel.
 */
export function reader() {
  const host = Object.assign(new EventTarget(), { isSecureContext: true });
  vi.stubGlobal("window", Object.assign(host, { top: host }));
  vi.stubGlobal("location", { origin, protocol: "moz-extension:" });
  const button = { onclick: () => {}, setAttribute: vi.fn() };
  const status = { textContent: "" };
  const dataset: Record<string, string> = {};
  const panel = Object.assign(new EventTarget(), {
    dataset,
    isConnected: true,
    querySelector: (selector: string) =>
      selector === "button" ? button : status,
  });
  vi.stubGlobal("document", { getElementById: () => panel });
  const folders = vi
    .fn<ReturnType<typeof readerChoiceSource>>()
    .mockResolvedValue(page);
  const tags = vi
    .fn<ReturnType<typeof readerChoiceSource>>()
    .mockResolvedValue({
      choices: [
        { id: choice.id.replace("folder:", "tag:"), title: "研究 🍃 · Tag 1" },
      ],
      more: false,
    });
  const current = vi.fn(() => true);
  const download = { click: vi.fn() };
  const root = panel as unknown as HTMLElement;
  mountReceiver(root, {
    identity,
    folders,
    tags,
    current,
    recheck: vi.fn(),
    download: download as unknown as HTMLButtonElement,
  });
  return { button, panel, root, folders, tags, current, download };
}
