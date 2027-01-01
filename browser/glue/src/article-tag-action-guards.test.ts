import { expect, it, vi } from "vitest";
import { another } from "./archive-group-fixture";
import { change, publish } from "./resource-page-fixture";
import { submitArticleTag } from "./article-tag-action";
import {
  reader,
  current,
  label,
  make,
  name,
  named,
} from "./article-tag-action-fixture";
import {
  add,
  capture,
  db,
  displayed,
  later,
  membership,
  queueFolder,
  read,
  remove,
  reply,
  snapshot,
  stage,
  tag,
} from "./tag-outbox-fixture";
import * as storage from "./storage";
import { SessionRejected } from "./session";

const attach = { kind: "add", tag } as const;
const detach = { kind: "remove", tag, observed: [membership] } as const;
const added = async () => publish(db, "added", [await change(3, add)]);
const concurrent = async () =>
  publish(db, "concurrent", [await change(4, { ...add, membership: later })]);
const trash = async () =>
  publish(db, "trash", [
    await change(3, {
      command: "SetLifecycle",
      items: [add.item],
      lifecycle: "Trashed",
    }),
  ]);

it("sends a first name only for a confirmed unnamed tag on the displayed live article", async () => {
  const r = reader();
  expect((await r.submit(name)).confirmed).toBe(false);
  await capture();
  expect((await r.submit(name)).confirmed).toBe(true);
  expect((await r.submit({ ...name, name: "Replacement" })).confirmed).toBe(
    false,
  );
  expect(await named()).toEqual(new Map([[tag, label]]));
  expect(r.order).toEqual(["name"]);
});

it("keeps the name unconfirmed after a lost reply, without replay or service text", async () => {
  const r = reader();
  await capture();
  r.names.mockRejectedValueOnce(Error(tag + label));
  const result = await r.submit(name);
  expect(result.confirmed).toBe(false);
  expect(result.message).toMatch(/unconfirmed.*download/i);
  expect(result.message).not.toContain(tag);
  expect(result.message).not.toContain(label);
  expect(r.names).toHaveBeenCalledOnce();
  expect(await named()).toEqual(new Map());
});

it("refuses all stale or trashed witnesses", async () => {
  const r = reader();
  await capture();
  for (const shown of [
    { ...displayed, generation: 2 },
    { ...displayed, folder: "changed" },
    { ...displayed, id: "item:" + another },
    { ...displayed, lifecycle: "Trashed" as const },
  ]) {
    for (const choice of [name, make, attach, detach]) {
      const result = await submitArticleTag(db, r.view, {
        current,
        displayed: shown,
        choice,
      });
      expect(result.confirmed).toBe(false);
    }
  }
  await trash();
  for (const choice of [name, make, attach])
    expect((await r.submit(choice)).confirmed).toBe(false);
  expect(r.order).toEqual([]);
  expect(await read()).toBeUndefined();
});

it("keeps an older queue head in front of fresh names and article edits", async () => {
  const r = reader();
  await capture();
  await queueFolder();
  for (const choice of [name, make, attach]) {
    const result = await r.submit(choice);
    expect(result.message).toMatch(/queued/i);
    expect(result.confirmed).toBe(false);
  }
  expect(r.order).toEqual([]);
});

it("rechecks a cookie for the wrong library without naming or reserving", async () => {
  const r = reader();
  await capture();
  r.live.library = "library:" + another;
  r.view.recheck.mockRejectedValue(Error(label));
  for (const choice of [name, make, attach])
    expect((await r.submit(choice)).confirmed).toBe(false);
  expect(r.view.recheck).toHaveBeenCalledTimes(3);
  expect(r.order).toEqual([]);
  expect(await read()).toBeUndefined();
});

it.each(["grant", "identity", "binding", "view", "article"])(
  "pins the %s through the session GET for a first name",
  async (field) => {
    const r = reader();
    await capture();
    const live = vi.fn(current);
    const request = { current: live, displayed, choice: name };
    r.session.mockImplementationOnce(() => {
      if (field === "grant") r.grant.csrf = "changed";
      if (field === "identity") r.view.identity.account = "changed";
      if (field === "binding") r.view.binding.incarnation = "changed";
      if (field === "view") r.view.active.mockReturnValue(false);
      if (field === "article") live.mockReturnValue(false);
      return Promise.resolve(Response.json(r.live));
    });
    const submission = submitArticleTag(db, r.view, request);
    request.current = vi.fn(current);
    expect((await submission).confirmed).toBe(false);
    expect(r.session).toHaveBeenCalledOnce();
    expect(r.names).not.toHaveBeenCalled();
    expect(await named()).toEqual(new Map());
  },
);

it("stops immediately after a creation commit if the initiating article retires", async () => {
  const r = reader();
  const live = vi.fn(current);
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementation(
    async (db, scope, write) => {
      const result = await commit(db, scope, write);
      if (write.remove) live.mockReturnValue(false);
      return result;
    },
  );
  const result = await submitArticleTag(db, r.view, {
    current: live,
    displayed,
    choice: make,
  });
  expect(result.confirmed).toBe(true);
  expect(result.message).toMatch(/created.*numbered/i);
  expect(r.order).toEqual(["CreateTag"]);
  expect(await read()).toBeUndefined();
  expect(r.view.refresh).toHaveBeenCalledOnce();
});

it("preserves an accepted change after download and refresh failures", async () => {
  const r = reader();
  await capture();
  r.view.download.mockRejectedValue(new SessionRejected());
  r.view.refresh.mockRejectedValue(Error(label));
  const result = await r.submit(attach);
  expect(result.confirmed).toBe(true);
  expect(result.message).toMatch(/added.*download.*reopen/i);
  expect(result.message).not.toContain(label);
  expect(r.view.recheck).toHaveBeenCalledOnce();
  expect(await read()).toBeUndefined();
});

it("refuses a removal if the live observed set changes during verification", async () => {
  await capture();
  await added();
  const r = reader();
  r.session.mockImplementationOnce(async () => {
    await concurrent();
    return Response.json(r.live);
  });
  const status = await r.submit(detach);
  expect(status.confirmed).toBe(false);
  expect(r.post).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("pins clicked observations and replays exactly those after a concurrent addition", async () => {
  await capture();
  await added();
  const r = reader();
  r.post.mockRejectedValueOnce(Error(label));
  const observed = [membership];
  const sending = r.submit({ ...detach, observed });
  observed.push(later);
  expect((await sending).confirmed).toBe(false);
  const pending = await read();
  if (!pending) throw Error("Missing reservation");
  expect(pending.command).toEqual(remove);
  await concurrent();
  r.view.download.mockImplementationOnce(async () => {
    await publish(db, "removed", [await change(5, remove)]);
    return true;
  });
  const request = { ...pending };
  const replay = r.submit({ kind: "retry", pending: request });
  request.operation = "changed";
  Object.assign(request.command, { command: "AddTag" });
  const status = await replay;
  expect(status.confirmed).toBe(true);
  expect(status.message).toMatch(/removal/i);
  expect(r.post.mock.calls[1]?.[1]?.body).toEqual(pending.bytes);
  expect((await snapshot()).organization?.memberships[0]?.observed).toEqual([
    later,
  ]);
});

it.each(["NoOp", "Deleted"])(
  "recovers a hidden article with %s and rejects changed operations",
  async (outcome) => {
    await capture();
    const pending = await stage(add);
    await trash();
    const r = reader();
    for (const changed of [
      { ...pending, operation: "operation:" + another },
      { ...pending, command: { ...add, membership: later } },
    ])
      expect(
        (await r.submit({ kind: "retry", pending: changed })).confirmed,
      ).toBe(false);
    expect(r.post).not.toHaveBeenCalled();
    const body = reply(
      pending,
      outcome === "Deleted" ? { PermanentRejection: "Deleted" } : outcome,
    );
    r.post.mockResolvedValueOnce(new Response(body));
    const result = await r.submit({ kind: "retry", pending });
    expect(result.confirmed).toBe(outcome === "NoOp");
    expect(result.message).toMatch(
      outcome === "NoOp" ? /no change/i : /deleted/i,
    );
    expect(r.post).toHaveBeenCalledOnce();
    expect(r.view.download).toHaveBeenCalledOnce();
    expect(await read()).toBeUndefined();
  },
);

it("preserves a verified first name when the selection retires immediately after its cache commit", async () => {
  await capture();
  const r = reader();
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementationOnce(
    async (db, scope, write) => {
      const result = await commit(db, scope, write);
      r.view.active.mockReturnValue(false);
      return result;
    },
  );
  const status = await r.submit(name);
  expect(await named()).toEqual(new Map([[tag, label]]));
  expect(status.confirmed).toBe(true);
  expect(r.view.refresh).not.toHaveBeenCalled();
});

it("keeps a pending creation when the confirmation transaction aborts", async () => {
  const r = reader();
  const commit = storage.commitRows;
  vi.spyOn(storage, "commitRows").mockImplementation((db, scope, write) => {
    if (write.remove) throw Error(label);
    return commit(db, scope, write);
  });
  const result = await r.submit(make);
  expect(result.confirmed).toBe(false);
  expect((await read())?.command.command).toBe("CreateTag");
  expect(r.order).toEqual(["CreateTag"]);
  expect(r.view.refresh).toHaveBeenCalledOnce();
});

it("refuses to reserve a creation when the displayed article enters Trash during the session check", async () => {
  await capture();
  const r = reader();
  r.session.mockImplementationOnce(async () => {
    await trash();
    return Response.json(r.live);
  });
  const result = await r.submit(make);
  expect(r.session).toHaveBeenCalledOnce();
  expect(r.post).not.toHaveBeenCalled();
  expect(r.names).not.toHaveBeenCalled();
  expect(result.confirmed).toBe(false);
  expect(await read()).toBeUndefined();
});
