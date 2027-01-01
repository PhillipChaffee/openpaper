import { afterEach, expect, it, vi } from "vitest";
import { binding, change, publish } from "./resource-page-fixture";
import {
  confirm,
  expected,
  items,
  read,
  reply,
  stage,
} from "./order-outbox-fixture";
import {
  db,
  reopen,
  tagService,
  queueFolder,
  snapshot,
  stage as stageTag,
  confirm as confirmTag,
  reply as tagReply,
  read as readTag,
} from "./tag-outbox-fixture";
import { pendingEditStatus, type ArchiveState } from "./folio-edit-head";
import { actions } from "./folio-edit-actions";
import { mountAccountPicker, type Controls } from "./account-picker";
import { settingsPicker } from "./saved-library-picker-fixture";
import { showArticles } from "./articles";

vi.mock("./articles", () => ({ showArticles: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

const orderLabel = "order change";
const emptyQueue = "No pending edits";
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

const pickerControls = () => {
  const status = { value: "" };
  const create = { disabled: true, onclick: async () => {} };
  return {
    picker: settingsPicker().picker,
    articles: { replaceChildren: vi.fn() },
    folders: {
      panel: { isConnected: false },
      status: {},
      send: { ownerDocument: {} },
    },
    items: {},
    create,
    download: { isConnected: true },
    downloadStatus: {},
    status,
  };
};

it("keeps authenticated Create folder behind a pending order and updates the retained list", async () => {
  const original = await stage();
  const { live, fetcher } = tagService();
  vi.stubGlobal("Option", vi.fn());
  const controls = pickerControls();
  const { status, create } = controls;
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

const retainedPicker = async () => {
  const { live, fetcher, post } = tagService();
  const download = vi.fn(() => Promise.resolve(true));
  const queueChanged = vi.fn<() => Promise<void>>();
  vi.stubGlobal("Option", vi.fn());
  const controls = pickerControls();
  const { status, create } = controls;
  let queue: ReturnType<typeof actions> | undefined;
  let latest: ArchiveState | undefined;
  vi.mocked(showArticles).mockImplementationOnce((_host, _db, selection) => {
    if (!selection.archive) throw Error("Missing signed-in reader");
    if (!selection.queueChanged) throw Error("Missing Settings refresh");
    queueChanged.mockImplementation(selection.queueChanged);
    queue = actions(
      db,
      { ...selection.archive, download },
      {
        queueChanged,
        owner: () => undefined,
        latest: () => latest,
        paint: (state) => {
          latest = state;
        },
        folio: true,
      },
    );
    const { refresh } = queue;
    selection.bindQueue?.(() => refresh("", "settings"));
    return Promise.resolve(() => refresh());
  });
  await mountAccountPicker(db, controls as unknown as Controls, {
    local: binding.local,
    destination: binding.remote,
    identity: live,
    recheck: async () => {},
  });
  if (!queue) throw Error("Missing queue");
  await queue.refresh();
  return {
    queue,
    status,
    create,
    fetcher,
    post,
    download,
    queueChanged,
    state: () => latest,
  };
};

it.each(["order", "tag"])(
  "refreshes retained Settings and the authoring generation after passive %s resolution",
  async (kind) => {
    const resolve =
      kind === "order"
        ? await stage().then((saved) => () => confirm(saved))
        : await stageTag().then((saved) => () => confirmTag(saved));
    const { queue, status, create, fetcher, state } = await retainedPicker();
    expect(status.value).toContain(kind + " change");
    await resolve();
    await queue.refresh();
    expect(state()?.order).toBeUndefined();
    expect(state()?.tag).toBeUndefined();
    await vi.waitFor(() => {
      expect(status.value).toContain(emptyQueue);
    });
    expect(status.value).not.toContain(binding.remote.account);
    await create.onclick();
    await vi.waitFor(() => {
      expect(state()?.folder).toBe(true);
    });
    expect(status.value).toContain("Create folder");
    expect(fetcher).not.toHaveBeenCalled();
  },
);

it.each(["order", "tag"] as const)(
  "shows the replacement %s staged while the confirmed order is downloading",
  async (kind) => {
    const original = await stage();
    const { queue, status, post, download, queueChanged, state } =
      await retainedPicker();
    post.mockResolvedValueOnce(new Response(reply(original)));
    download.mockImplementationOnce(async () => {
      expect(state()?.busy).toBe(true);
      expect(status.value).toContain(emptyQueue);
      if (kind === "order") await stage();
      else await stageTag();
      return true;
    });
    const action = { items, expected, retryOperation: original.operation };
    await expect(
      queue.performOrder({ action, current }),
    ).resolves.toMatchObject({ downloaded: true });
    const replacement = kind === "order" ? await read() : await readTag();
    expect(replacement).toBeDefined();
    expect(state()?.[kind]).toEqual(replacement);
    expect(status.value).toContain(kind + " change");
    expect(status.value).not.toContain(binding.remote.account);
    await queue.refresh();
    expect(queueChanged).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0]?.[1]?.body).toEqual(original.bytes);
  },
);

it("shows the order staged during a confirmed tag reload", async () => {
  const pending = await stageTag();
  const { queue, status, post, queueChanged, state } = await retainedPicker();
  post.mockResolvedValueOnce(new Response(tagReply(pending)));
  const result = await queue.performTag(
    { current, choice: { kind: "retry", pending } },
    async () => {
      expect(state()?.busy).toBe(true);
      expect(status.value).toContain(emptyQueue);
      await stage();
      return true;
    },
  );
  expect(result?.confirmed).toBe(true);
  expect(state()?.order).toEqual(await read());
  expect(status.value).toContain(orderLabel);
  await queue.refresh();
  expect(queueChanged).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledOnce();
  expect(post.mock.calls[0]?.[1]?.body).toEqual(pending.bytes);
});
