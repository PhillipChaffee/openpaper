import { expect, it, vi } from "vitest";
import {
  binding,
  first,
  identity,
  librarySnapshot,
  list,
  position,
  read,
  setup,
} from "./articles-fixture";
import type { PositionReader } from "./reading-position-prompt";

/** Open a synthetic selected library with a captured position subscription.
 * @returns Retained row, reader binding and refresh probes.
 */
async function library() {
  const { root, show } = setup();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  const move = vi.fn();
  const stop = vi.fn();
  const connect = vi.fn<PositionReader["connect"]>(() => ({ move, stop }));
  list.mockResolvedValue(librarySnapshot([first]));
  const refresh = await show({ connect });
  const open = root.at("li").at("button").onclick;
  const connector = () => position.mock.lastCall?.[2].connect;
  return { root, refresh, open, connector, connect, move, stop };
}

it("connects the article generation and digest with the measured scalar length", async () => {
  const { root, open, connector, connect, move, stop } = await library();
  read.mockResolvedValueOnce({
    text: "雪 😀 e\u0301",
    articleGeneration: first.generation,
    generation: 99,
  });
  await open();
  expect(identity).toHaveBeenCalledExactlyOnceWith(
    binding,
    first.id,
    "雪 😀 e\u0301",
  );
  expect(position.mock.lastCall?.[1]).toBe("position-key");
  const session = connector()?.({
    current: () => 0,
    resume: vi.fn(),
    length: 6,
  });
  expect(connect).toHaveBeenCalledExactlyOnceWith(
    {
      item: first.id,
      generation: first.generation,
      digest: "test-digest",
      length: 6,
    },
    expect.anything(),
  );
  const resume = root
    .find("button")
    .find((button) => button.textContent === "Resume from other device");
  const prompt = resume?.parent;
  const panel = prompt?.parent;
  const body = root.find("div").find((node) => node.textContent === "雪 😀 é");
  if (!prompt || !panel || !body) throw Error("Missing reading prompt or body");
  expect(panel.children.indexOf(prompt)).toBeLessThan(
    panel.children.indexOf(body),
  );
  session?.stop();
  session?.stop();
  session?.move(1);
  expect(stop).toHaveBeenCalledOnce();
  expect(move).not.toHaveBeenCalled();
  await root.at("button").onclick();
});

it("keeps an old row's local reading available without combining it with a different generation", async () => {
  const { root, open, connector } = await library();
  read.mockResolvedValueOnce({
    text: "old body",
    articleGeneration: first.generation + 1,
  });
  await open();
  expect(connector()).toBeUndefined();
  expect(position.mock.lastCall?.[1]).toBe("position-key");
  expect(root.at("div", 2).textContent).toBe("old body");
  await root.at("button").onclick();

  const { open: next, refresh } = await library();
  let finish!: (value: unknown) => void;
  read.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const opening = next();
  list.mockResolvedValue(
    librarySnapshot([{ ...first, generation: first.generation + 1 }]),
  );
  await refresh();
  finish({ text: "old body", articleGeneration: first.generation });
  await opening;
  expect(position.mock.lastCall?.[2].connect).toBeUndefined();
});

it("keeps local-only behavior when identity hashing is unavailable", async () => {
  const { open, connector } = await library();
  identity.mockResolvedValueOnce(undefined);
  read.mockResolvedValueOnce({
    text: "body",
    articleGeneration: first.generation,
  });
  await open();
  expect(position.mock.lastCall?.[1]).toBeUndefined();
  expect(connector()).toBeUndefined();
});
