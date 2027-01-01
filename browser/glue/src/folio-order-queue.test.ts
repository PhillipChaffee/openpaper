import { afterEach, expect, it, vi } from "vitest";
import { binding, change, publish } from "./resource-page-fixture";
import { expected, items, read, reply, stage } from "./order-outbox-fixture";
import {
  db,
  reopen,
  tagService,
  queueFolder,
  snapshot,
} from "./tag-outbox-fixture";
import { pendingEditStatus, type ArchiveState } from "./folio-edit-head";
import { actions } from "./folio-edit-actions";
import { mountAccountPicker, type Controls } from "./account-picker";
import { settingsPicker } from "./saved-library-picker-fixture";
import { showArticles } from "./articles";

vi.mock("./articles", () => ({ showArticles: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

const orderLabel = "order change";
const current = () => true;
const mount = () => {
  const service = tagService();
  const view = {
    ...service.selected,
    active: current,
    refresh: vi.fn(async () => {}),
    recheck: vi.fn(async () => {}),
    download: vi.fn(() => Promise.resolve(true)),
  };
  let latest: ArchiveState | undefined;
  const queue = actions(db, view, {
    owner: () => undefined,
    latest: () => latest,
    paint: (queue) => {
      latest = queue;
    },
    folio: true,
  });
  return { queue, view, service, state: () => latest };
};

it("keeps a lost operation across reload and later downloads, then sends only the original POST", async () => {
  const first = mount();
  await first.queue.refresh();
  first.service.post.mockRejectedValueOnce(Error("response lost"));
  await first.queue.performOrder({ action: { expected, items }, current });
  const saved = await read();
  if (!saved) throw Error("Missing original");
  expect(first.state()?.order).toEqual(saved);
  expect(first.service.post.mock.calls[0]?.[1]?.body).toEqual(saved.bytes);
  expect(first.view.download).not.toHaveBeenCalled();
  await queueFolder();
  await reopen();
  await publish(db, "independent", [
    await change(5, { command: "Reorder", items }, 8),
  ]);
  const { service, queue, state, view } = mount();
  await queue.refresh();
  expect(state()?.order).toEqual(saved);
  expect(state()?.message).toContain("Retry order change");
  expect(service.fetcher).not.toHaveBeenCalled();
  expect(await pendingEditStatus(db, binding)).toContain(orderLabel);
  const action = {
    items: saved.items,
    expected: saved.expected,
    retryOperation: saved.operation,
  };
  service.post.mockResolvedValueOnce(new Response(reply(saved, "NoOp")));
  const sending = queue.performOrder({ action, current });
  expect(state()?.busy).toBe(true);
  expect(await queue.performOrder({ action, current })).toBeUndefined();
  await expect(sending).resolves.toMatchObject({ downloaded: true });
  expect(service.post).toHaveBeenCalledOnce();
  expect(service.post.mock.calls[0]?.[1]?.body).toEqual(saved.bytes);
  expect(await read()).toBeUndefined();
  expect(state()?.folder).toBe(true);
  expect(state()?.message).toContain("Library settings");
  expect(view.download).toHaveBeenCalledOnce();
  expect((await snapshot()).organization?.order).toEqual(items);
});

it("refuses a changed durable order between the gesture and reservation", async () => {
  const { service, queue, view } = mount();
  await queue.refresh();
  service.session.mockImplementationOnce(async () => {
    await publish(db, "independent", [
      await change(5, { command: "Reorder", items }, 8),
    ]);
    return Response.json(service.live);
  });
  const result = await queue.performOrder({
    action: { expected, items },
    current,
  });
  expect(result?.message).toMatch(/download/iu);
  expect(service.post).not.toHaveBeenCalled();
  expect(view.download).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("keeps authenticated Create folder behind a pending order and updates the retained list", async () => {
  const original = await stage();
  const { live, fetcher } = tagService();
  vi.stubGlobal("Option", vi.fn());
  const status = { value: "" };
  const create = { disabled: true, onclick: async () => {} };
  const controls = {
    picker: settingsPicker().picker,
    articles: { replaceChildren: vi.fn() },
    items: {},
    create,
    download: { isConnected: true },
    downloadStatus: {},
    status,
  };
  const refresh = vi.fn(async () => {});
  vi.mocked(showArticles).mockImplementationOnce((_host, _db, selection) => {
    selection.bindQueue?.(refresh);
    return Promise.resolve(async () => {});
  });
  await mountAccountPicker(db, controls as unknown as Controls, {
    local: binding.local,
    destination: binding.remote,
    identity: live,
    recheck: async () => {},
  });
  expect(status.value).toContain(orderLabel);
  expect(status.value).not.toContain(original.operation);
  expect(create.disabled).toBe(false);
  refresh.mockClear();
  await create.onclick();
  expect(create.disabled).toBe(false);
  expect(status.value).toContain(orderLabel);
  expect(refresh).toHaveBeenCalledOnce();
  expect(await read()).toEqual(original);
  expect(fetcher).not.toHaveBeenCalled();
});
