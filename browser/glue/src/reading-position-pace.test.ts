import { afterEach, expect, it, vi } from "vitest";
import { setup } from "./reading-position-controls-fixture";
import { ref, getRoute, setRoute } from "./reading-position-transport-fixture";
import { reply, requests, selector } from "./reading-position-sync-fixture";
import { viewport } from "./reading-position-fixture";
import { Control } from "./paced-reading-fixture";
import { positionPrompt } from "./reading-position-prompt";
import { readingControls } from "./reading-controls";
import { confirmedScope } from "./confirmed";

const bookmark = "paced-bookmark";
const twoWords = "a b";
const synced = /synced/iu;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Bind the actual paced reader, scalar tracker and inline prompt at 100 words per minute.
 * @param text - Synthetic article whose word starts are two scalars apart.
 * @param enrolled - Mount a saved consent choice with an outstanding resume offer.
 * @returns Playback controls, position store and observable HTTP requests.
 */
async function paced(text = twoWords, enrolled = false) {
  const ui = await setup(true, enrolled);
  const article = { ...ref, length: text.length };
  const connect = await ui.controller.prepare(article);
  const storage = localStorage;
  const view = viewport(null, null, text);
  Object.assign(ui.events, { matchMedia: view.window.matchMedia });
  vi.stubGlobal("window", ui.events);
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), document, {
      createElement: (tag: string) => new Control(tag),
    }),
  );
  const host = new Control("div");
  const { tools } = readingControls();
  Object.assign(tools.panel, {
    after: (node: Control) => {
      host.append(node);
    },
  });
  view.subscription.connect = positionPrompt(
    host as unknown as HTMLElement,
    article,
    { connect },
  );
  if (enrolled) ui.service.post.mockResolvedValueOnce(reply(article, 1, 1));
  const close = view.bind(bookmark, undefined, (source) =>
    tools.bind(source, Uint32Array.of(1, 3)),
  );
  const [prompt, , panel] = host.children;
  const [resume] = host.find("button");
  const [play] = panel?.find("button") ?? [];
  const [rate] = panel?.find("select") ?? [];
  if (!prompt || !panel || !play || !rate || !resume)
    throw Error("Missing reader controls");
  if (enrolled)
    await vi.waitFor(() => {
      expect(prompt.hidden).toBe(false);
    });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  panel.open = true;
  panel.ontoggle?.();
  rate.value = "100";
  rate.onchange?.();
  play.onclick?.();
  return { ui, article, prompt, resume, play, view, close };
}

/** Deliver a real sibling change through the browser storage event.
 * @param ui - Originally disabled reader with playback in progress.
 */
async function grantFromSibling(ui: Awaited<ReturnType<typeof setup>>) {
  const other = ui.mount();
  await vi.waitFor(() => {
    expect(other.checkbox.disabled).toBe(false);
  });
  other.change(true);
  await vi.waitFor(() => {
    expect(other.status.value).toMatch(synced);
  });
  const key =
    "openpaper:reading-positions:1:" +
    JSON.stringify(confirmedScope(ui.selected.binding)) +
    ":enrollment";
  ui.events.dispatchEvent(Object.assign(new Event("storage"), { key }));
  other.stop();
}

it.each(["explicit", "sibling", "re-enable"])(
  "keeps the last word reached before %s consent local through automatic stop",
  async (mode) => {
    const { ui, article, play, view, close } = await paced(
      twoWords,
      mode === "re-enable",
    );
    if (mode === "re-enable") ui.change(false);
    await vi.advanceTimersByTimeAsync(670);
    expect(play.textContent).toBe("Pause");
    view.button.onclick?.();
    ui.service.post.mockResolvedValueOnce(reply(article, 0, null));
    if (mode === "sibling") {
      await grantFromSibling(ui);
    } else ui.change(true);
    await vi.waitFor(() => {
      expect(ui.status.value).toMatch(synced);
    });
    await vi.advanceTimersByTimeAsync(530);
    expect(play.textContent).toBe("Play");
    expect(ui.values.get(bookmark)).toBe("2");
    close();
    await vi.waitFor(() => {
      expect(ui.status.value).toMatch(synced);
    });
    expect(requests(ui.service).map(([route]) => route)).toEqual(
      mode === "re-enable" ? [getRoute, getRoute] : [getRoute],
    );
    expect(await ui.store.view(article)).toMatchObject({ waiting: 0 });
    ui.stop();
    ui.db.close();
  },
);

it("shares only a later advance under the new consent", async () => {
  const { ui, article, close } = await paced("a b c");
  await vi.advanceTimersByTimeAsync(670);
  ui.service.post
    .mockResolvedValueOnce(reply(article, 0, null))
    .mockResolvedValueOnce(reply(article, 1, 4));
  ui.change(true);
  await vi.waitFor(() => {
    expect(ui.status.value).toMatch(synced);
  });
  await vi.advanceTimersByTimeAsync(1_130);
  close();
  await vi.waitFor(async () => {
    expect(await ui.store.view(article)).toMatchObject({
      offset: 4,
      waiting: 0,
    });
  });
  expect(requests(ui.service)).toEqual([
    [getRoute, selector(article)],
    [setRoute, { ...selector(article), expected_revision: 0, offset: 4 }],
  ]);
  ui.stop();
  ui.db.close();
});

it("dismisses an offer at the paced advance and ignores a late Resume click", async () => {
  const { ui, prompt, resume, close } = await paced(twoWords, true);
  const click = resume.onclick;
  expect(ui.values.has(bookmark)).toBe(false);
  expect(prompt.hidden).toBe(false);
  await vi.advanceTimersByTimeAsync(670);
  expect(prompt.hidden).toBe(true);
  click?.();
  expect(ui.values.get(bookmark)).toBe("2");
  ui.stop();
  close();
  ui.db.close();
});
