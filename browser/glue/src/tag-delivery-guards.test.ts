import { afterEach, expect, it, vi } from "vitest";
import { deliverTag } from "./tag-delivery";
import type { TagAction } from "./tag-outbox";
import type { ArticleSummary } from "./resources";
import { another } from "./archive-group-fixture";
import { change, publish } from "./resource-page-fixture";
import * as storage from "./storage";
import {
  add,
  capture,
  confirm,
  create,
  db,
  displayed,
  later,
  marker,
  membership,
  outbox,
  read,
  remove,
  reply,
  row,
  snapshot,
  stage,
  tagService,
} from "./tag-outbox-fixture";

afterEach(() => vi.unstubAllGlobals());
const changed = "changed";
const fresh = { command: create };
const foreign = "library:" + another;

it("rejects malformed commands, witnesses and retries before session or database I/O", async () => {
  const service = tagService();
  const reads = vi.spyOn(storage, "readCheckpoint");
  for (const action of [
    { command: { ...create, name: "unexpected" } },
    { command: { ...add, membership: add.item }, displayed },
    { command: { ...remove, observed: [] }, displayed },
    { command: add },
    { command: remove, displayed: { ...displayed, id: foreign } },
    { command: add, displayed: { ...displayed, generation: -1 } },
    { ...fresh, retry: "" },
    { ...fresh, retry: null },
    { ...fresh, retry: add.tag },
  ]) {
    await expect(
      deliverTag(db, service.selected, action as TagAction),
    ).rejects.toBeDefined();
  }
  expect(service.fetcher).not.toHaveBeenCalled();
  expect(reads).not.toHaveBeenCalled();
});

it("rejects oversized session IDs before reading a grant or contacting the service", async () => {
  const service = tagService();
  const getItem = vi.spyOn(localStorage, "getItem");
  service.selected.binding.local = "x".repeat(65536);
  await expect(deliverTag(db, service.selected, fresh)).rejects.toThrow(
    "Invalid tag session",
  );
  expect(getItem).not.toHaveBeenCalled();
  expect(service.fetcher).not.toHaveBeenCalled();
});

it("checks cancellation and the initiating view before session verification", async () => {
  const service = tagService();
  const hidden = () => {
    throw Error("closed view");
  };
  await expect(
    deliverTag(db, { ...service.selected, check: hidden }, fresh),
  ).rejects.toThrow("closed view");
  service.controller.abort();
  await expect(deliverTag(db, service.selected, fresh)).rejects.toBeDefined();
  expect(service.fetcher).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("refuses a cookie for another library before reserving the tag", async () => {
  const service = tagService();
  service.live.library = foreign;
  await expect(deliverTag(db, service.selected, fresh)).rejects.toThrow(
    "Sign in again",
  );
  expect(service.session).toHaveBeenCalledOnce();
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("checks removal observations against the download made during session verification", async () => {
  await capture();
  await publish(db, "added", [await change(3, add)]);
  const service = tagService();
  service.session.mockImplementationOnce(async () => {
    await publish(db, "concurrent-addition", [
      await change(4, { ...add, membership: later }),
    ]);
    return Response.json(service.live);
  });
  await expect(
    deliverTag(db, service.selected, { command: remove, displayed }),
  ).rejects.toBeDefined();
  expect((await snapshot()).organization?.memberships[0]?.observed).toEqual([
    membership,
    later,
  ]);
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("keeps the displayed article witness across a download while verifying the session", async () => {
  await capture();
  const service = tagService();
  const shown: Pick<ArticleSummary, keyof typeof displayed> = { ...displayed };
  service.session.mockImplementationOnce(async () => {
    await publish(db, "archived", [
      await change(3, {
        command: "SetLifecycle",
        items: [add.item],
        lifecycle: "Archived",
      }),
    ]);
    shown.lifecycle = "Archived";
    return Response.json(service.live);
  });
  await expect(
    deliverTag(db, service.selected, { command: add, displayed: shown }),
  ).rejects.toThrow("Article selection changed");
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("refuses another reservation installed during the session lookup", async () => {
  const original = await stage();
  const service = tagService();
  service.session.mockImplementationOnce(async () => {
    await confirm(original);
    await stage();
    return Response.json(service.live);
  });
  await expect(
    deliverTag(db, service.selected, {
      command: original.command,
      retry: original.operation,
    }),
  ).rejects.toThrow(changed);
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toMatchObject({ command: create, sequence: 2 });
});

it.each(["library", "incarnation", "identity", "grant", "view"] as const)(
  "fences a changed %s across the session lookup",
  async (field) => {
    const service = tagService();
    const selected = service.selected;
    service.session.mockImplementationOnce(() => {
      if (field === "library")
        selected.binding = { ...selected.binding, local: foreign };
      if (field === "incarnation")
        selected.binding.incarnation = "incarnation:" + another;
      if (field === "identity") selected.identity.library = foreign;
      if (field === "grant") service.grant.csrf = "replacement";
      if (field === "view") selected.check = vi.fn();
      return Promise.resolve(Response.json(service.live));
    });
    await expect(deliverTag(db, selected, fresh)).rejects.toThrow(changed);
    expect(service.post).not.toHaveBeenCalled();
    expect(await read()).toBeUndefined();
  },
);

it("allows an advancing sequence within the same mounted device identity", async () => {
  const service = tagService();
  service.session.mockImplementationOnce(() => {
    service.selected.binding = {
      ...service.selected.binding,
      last_sequence: 1,
    };
    return Promise.resolve(Response.json(service.live));
  });
  service.post.mockRejectedValueOnce(Error("response lost"));
  await expect(deliverTag(db, service.selected, fresh)).rejects.toThrow(
    "response lost",
  );
  expect(service.post).toHaveBeenCalledOnce();
  expect(await read()).toMatchObject({ sequence: 1 });
});

it("does not send a reservation if the replica changes after the write", async () => {
  const service = tagService();
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (store, where, action) => {
      const result = await commit(store, where, action);
      service.selected.binding.remote.library = foreign;
      return result;
    },
  );
  await expect(deliverTag(db, service.selected, fresh)).rejects.toThrow(
    changed,
  );
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toMatchObject({ command: create, sequence: 1 });
});

it("retains the reservation when the session detaches during POST or confirmation", async () => {
  const original = await stage();
  const service = tagService();
  const action = { command: create, retry: original.operation };
  service.post.mockImplementationOnce(() => {
    service.controller.abort();
    return Promise.resolve(new Response(reply(original)));
  });
  await expect(deliverTag(db, service.selected, action)).rejects.toBeDefined();
  expect(await read()).toEqual(original);
  const next = tagService();
  next.post.mockResolvedValueOnce(new Response(reply(original)));
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    (store, where, write) => {
      next.selected.identity.device = "device:" + another;
      return commit(store, where, write);
    },
  );
  await expect(deliverTag(db, next.selected, action)).rejects.toThrow(changed);
  expect(await read()).toEqual(original);
});

it("returns the verified outcome when the view retires after the confirmation commit", async () => {
  const pending = await stage();
  const service = tagService();
  service.post.mockResolvedValueOnce(new Response(reply(pending, "NoOp")));
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (store, where, write) => {
      const result = await commit(store, where, write);
      service.controller.abort();
      return result;
    },
  );
  await expect(
    deliverTag(db, service.selected, {
      command: create,
      retry: pending.operation,
    }),
  ).resolves.toBe("NoOp");
  expect(service.controller.signal.aborted).toBe(true);
  expect(await row(marker)).toBeUndefined();
  expect(await row(outbox(pending.operation))).toBeUndefined();
  expect(await read()).toBeUndefined();
});

it("cannot send a tag from a different stored binding", async () => {
  const pending = await stage();
  const service = tagService();
  service.selected.binding.local = foreign;
  await expect(
    deliverTag(db, service.selected, {
      command: create,
      retry: pending.operation,
    }),
  ).rejects.toBeDefined();
  expect(service.post).not.toHaveBeenCalled();
  expect(await read()).toEqual(pending);
});
