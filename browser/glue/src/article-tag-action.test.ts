import { expect, it, vi } from "vitest";
import { another, uuid } from "./archive-group-fixture";
import { assignTagName } from "./tag-names";
import { binding, change, publish } from "./resource-page-fixture";
import {
  submitArticleTag,
  validTagName,
  type TagSubmission,
} from "./article-tag-action";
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
  create,
  db,
  displayed,
  read,
  snapshot,
  tag,
  membership,
  queueFolder,
} from "./tag-outbox-fixture";

const added = async () => publish(db, "added", [await change(3, add)]);

it("validates exact UTF-8 name bytes before reserving or posting", async () => {
  const r = reader();
  expect(validTagName(binding, "é".repeat(64))).toBe(true);
  for (const invalid of [
    "",
    "a".repeat(129),
    " a",
    "a ",
    "a\u0000b",
    "é".repeat(65),
  ]) {
    expect(validTagName(binding, invalid)).toBe(false);
    for (const choice of [make, name])
      expect((await r.submit({ ...choice, name: invalid })).confirmed).toBe(
        false,
      );
  }
  expect(r.fetcher).not.toHaveBeenCalled();
  expect(r.names).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("creates, names and attaches to the original article through two verified pages", async () => {
  const r = reader();
  vi.spyOn(crypto, "randomUUID")
    .mockReturnValueOnce(uuid)
    .mockReturnValueOnce(another)
    .mockReturnValueOnce(uuid);
  r.view.download
    .mockImplementationOnce(async () => {
      r.order.push("download");
      await capture();
      r.view.binding.last_sequence++;
      return true;
    })
    .mockImplementationOnce(async () => {
      r.order.push("download");
      await added();
      return true;
    });
  const shown = { ...displayed };
  const choice = { ...make, name: label };
  const result = submitArticleTag(db, r.view, {
    current,
    displayed: shown,
    choice,
  });
  shown.generation++;
  choice.name = "Changed";
  const status = await result;
  expect(status.confirmed).toBe(true);
  expect(status.message).toMatch(/added/i);
  expect(r.order).toEqual([
    "CreateTag",
    "name",
    "download",
    "AddTag",
    "download",
  ]);
  expect(await named()).toEqual(new Map([[tag, label]]));
  expect((await snapshot()).organization?.memberships).toEqual([
    { item: add.item, tag, observed: [membership] },
  ]);
  expect(r.view.refresh).toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("recovers a lost creation without ever storing the name or replaying the next steps", async () => {
  const r = reader();
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(uuid);
  r.post.mockRejectedValueOnce(Error(label));
  const status = await r.submit(make);
  expect(status.confirmed).toBe(false);
  expect(status.message).toMatch(/pending/i);
  expect(status.message).not.toContain(label);
  expect(r.view.refresh).toHaveBeenCalledOnce();
  const pending = await read();
  if (!pending) throw Error("Missing reservation");
  expect(pending.command).toEqual(create);
  expect(new TextDecoder().decode(pending.bytes)).not.toContain(label);
  const retry = await r.submit({ kind: "retry", pending });
  expect(retry.confirmed).toBe(true);
  expect(retry.message).toMatch(/numbered/i);
  expect(r.post.mock.calls[1]?.[1]?.body).toEqual(pending.bytes);
  expect(r.order).toEqual(["CreateTag", "download"]);
  expect(await read()).toBeUndefined();
});

it("stops on NoOp without naming a colliding tag", async () => {
  const r = reader();
  r.post.mockImplementationOnce(r.settle("NoOp"));
  r.view.download.mockResolvedValueOnce(false);
  const status = await r.submit(make);
  expect(status.message).toMatch(/already exists.*download again/i);
  expect(r.post).toHaveBeenCalledOnce();
  expect(r.names).not.toHaveBeenCalled();
});

it.each([409, 401, 503])(
  "keeps the created tag on name failure %i",
  async (status) => {
    const r = reader();
    r.names.mockResolvedValueOnce(new Response(label, { status }));
    const result = await r.submit(make);
    expect(result.confirmed).toBe(true);
    expect(result.message).toMatch(/created.*download.*numbered/i);
    expect(result.message).not.toContain(label);
    expect(result.message).toMatch(
      status === 409 ? /couldn’t be named/ : /unconfirmed/,
    );
    expect(r.view.recheck).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    expect(r.order).toEqual(["CreateTag", "name"]);
    expect(await read()).toBeUndefined();
  },
);

it.each(["failed", "missing", "changed", "closed"])(
  "stops before attachment on %s selection or feed",
  async (mode) => {
    const r = reader();
    vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(uuid);
    const active = vi.fn(current);
    r.view.download.mockImplementationOnce(async () => {
      if (mode === "failed") throw Error(label);
      if (mode !== "missing") await capture();
      if (mode === "changed")
        await publish(db, "archived", [
          await change(3, {
            command: "SetLifecycle",
            items: [add.item],
            lifecycle: "Archived",
          }),
        ]);
      if (mode === "closed") active.mockReturnValue(false);
      return true;
    });
    const result = await submitArticleTag(db, r.view, {
      current: active,
      displayed,
      choice: make,
    });
    expect(result.confirmed).toBe(true);
    expect(result.message).toMatch(/named.*download.*existing tag/i);
    expect(r.post).toHaveBeenCalledOnce();
    expect(r.view.refresh).toHaveBeenCalledOnce();
    expect(await named()).toEqual(new Map([[tag, label]]));
  },
);

it.each(["lost", "declined", "delayed"])(
  "reports the committed steps after a %s attachment",
  async (mode) => {
    const r = reader();
    vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(uuid);
    r.view.download
      .mockImplementationOnce(async () => {
        await capture();
        return true;
      })
      .mockResolvedValueOnce(false);
    r.post.mockImplementationOnce(r.settle());
    if (mode === "lost") r.post.mockRejectedValueOnce(Error(label));
    if (mode === "declined")
      r.post.mockImplementationOnce(
        r.settle({ PermanentRejection: "InvalidState" }),
      );
    const result = await r.submit(make);
    expect(result.confirmed).toBe(true);
    expect(result.message).toMatch(/created and named/i);
    expect(result.message).not.toContain(label);
    expect(result.message).toMatch(
      {
        lost: /pending.*download/i,
        declined: /declined.*download/i,
        delayed: /added.*download/i,
      }[mode] ?? /unexpected/,
    );
    expect(result.message).not.toMatch(/add the existing tag/i);
    expect((await read())?.command.command).toBe(
      mode === "lost" ? "AddTag" : undefined,
    );
    expect(r.post).toHaveBeenCalledTimes(2);
    expect(r.names).toHaveBeenCalledOnce();
  },
);

it("refuses malformed submissions before they can become new reservations", async () => {
  const r = reader();
  for (const request of [
    { current, displayed, choice: { kind: "create" } },
    { current, choice: make },
    { current, choice: { kind: "retry", pending: { command: create } } },
  ]) {
    const status = await submitArticleTag(
      db,
      r.view,
      request as unknown as TagSubmission,
    );
    expect(status.confirmed).toBe(false);
  }
  expect(r.fetcher).not.toHaveBeenCalled();
  expect(r.names).not.toHaveBeenCalled();
  expect(await read()).toBeUndefined();
});

it("validates exactly the private value that is later assigned", async () => {
  const r = reader();
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(uuid);
  const input = vi.fn(() => " ").mockReturnValueOnce(label);
  const result = await r.submit({
    kind: "create",
    get name() {
      return input();
    },
  });
  expect(result.confirmed).toBe(true);
  expect(input).toHaveBeenCalledOnce();
  expect(await named()).toEqual(new Map([[tag, label]]));
});

it.each(["article", "name", "same name", "queue"])(
  "rechecks the %s after the session GET before assigning a first name",
  async (mode) => {
    const r = reader();
    await capture();
    const namedElsewhere = mode.endsWith("name");
    r.session.mockImplementationOnce(async () => {
      if (mode === "article")
        await publish(db, "trash", [
          await change(3, {
            command: "SetLifecycle",
            items: [add.item],
            lifecycle: "Trashed",
          }),
        ]);
      if (namedElsewhere)
        await assignTagName(db, r.selected, {
          id: tag,
          name: mode === "name" ? "Already named" : label,
        });
      if (mode === "queue") await queueFolder();
      return Response.json(r.live);
    });
    const result = await r.submit(name);
    expect(r.names).toHaveBeenCalledTimes(namedElsewhere ? 1 : 0);
    expect(result.confirmed).toBe(false);
    expect(result.message).toMatch(
      mode === "queue" ? /queued/ : /selection changed/,
    );
  },
);

it("keeps an accepted creation unnamed if its article retires during the second session GET", async () => {
  const r = reader();
  r.session
    .mockResolvedValueOnce(Response.json(r.live))
    .mockImplementationOnce(async () => {
      await publish(db, "trash", [
        await change(2, {
          command: "SetLifecycle",
          items: [add.item],
          lifecycle: "Trashed",
        }),
      ]);
      return Response.json(r.live);
    });
  const result = await r.submit(make);
  expect(result.confirmed).toBe(true);
  expect(result.message).toMatch(/created.*numbered/i);
  expect(r.order).toEqual(["CreateTag"]);
  expect(r.view.download).not.toHaveBeenCalled();
});
