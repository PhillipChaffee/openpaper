import { vi } from "vitest";
import type { setup } from "./reading-position-controls-fixture";
import { ref } from "./reading-position-transport-fixture";
import { viewport } from "./reading-position-fixture";
import { Control } from "./paced-reading-fixture";
import { positionPrompt, type PositionReader } from "./reading-position-prompt";
export const article = { ...ref, length: 120 };
export const bookmark = "synthetic-reading-bookmark";

/** Connect the actual scalar tracker and prompt to the selected position controller.
 * @param ui - Real durable preference store and selected browser account.
 * @param controller - Existing or reopened library selection.
 * @param initial - Optional temporary passage in scalar coordinates.
 * @returns Visible prompt, tracked geometry and local bookmark operations.
 */
export async function tracker(
  ui: Awaited<ReturnType<typeof setup>>,
  controller: PositionReader,
  initial?: number,
) {
  const connect: PositionReader["connect"] = controller.prepare
    ? await controller.prepare(article)
    : (actual, reader) => controller.connect(actual, reader);
  const storage = localStorage;
  const view = viewport(null);
  if (initial !== undefined) view.subscription.initial = initial;
  Object.assign(ui.events, { matchMedia: view.window.matchMedia });
  vi.stubGlobal("window", ui.events);
  vi.stubGlobal("localStorage", storage);
  Object.assign(document, { createElement: (tag: string) => new Control(tag) });
  const host = new Control("div");
  view.subscription.connect = positionPrompt(
    host as unknown as HTMLElement,
    article,
    { connect },
  );
  const close = view.bind(bookmark);
  const [prompt] = host.children;
  const [resume, stay] = host.find("button");
  if (!prompt || !resume || !stay) throw Error("Missing actual prompt");
  return { view, close, prompt, resume, stay };
}
