import { expect, it } from "vitest";
import {
  deliveryFixture,
  localNote,
} from "./article-annotation-delivery-fixture";
import { article, entry, scope } from "./article-annotation-transport-fixture";

it.each([
  [401, "sign-in"],
  [403, "sign-in"],
  [413, "full"],
  [429, "rate-limited"],
  [500, "retry"],
] as const)(
  "maps HTTP %i to %s and leaves durable state alone",
  async (code, expected) => {
    const f = await deliveryFixture();
    const checkpoint = await f.enable();
    f.model.changes.mockReturnValueOnce(
      new Response("synthetic response detail", { status: code }),
    );
    expect(await f.run()).toEqual({
      status: expected,
      conflicts: [],
      checkpoint,
    });
    expect(f.committed).not.toHaveBeenCalled();
  },
);

it("pauses delivery on a missing capability", async () => {
  const f = await deliveryFixture();
  const checkpoint = await f.enable();
  f.service.capability.mockResolvedValueOnce(
    new Response(null, { status: 404 }),
  );
  expect(await f.run()).toEqual({
    status: "unavailable",
    conflicts: [],
    checkpoint,
  });
  expect(f.service.posts()).toEqual([]);
});

it("pulls from zero after a 409 and stops after a repeated refusal", async () => {
  const f = await deliveryFixture();
  await f.notes.change(localNote);
  await f.enable();
  f.model.set.mockImplementation(() => new Response(null, { status: 409 }));
  expect((await f.run()).status).toBe("retry");
  expect(f.model.changes.mock.calls).toEqual([[0], [0]]);
  expect(f.model.set).toHaveBeenCalledTimes(2);
  expect(f.committed).toHaveBeenCalledTimes(1);
});

it("a 409 after resolving an edit requires rechecking the competing versions", async () => {
  const f = await deliveryFixture();
  await f.enable();
  f.model.save(entry);
  await f.run();
  await f.notes.change({
    op: "edit",
    original: await f.savedNote(),
    note: "mine",
  });
  f.model.save({ ...entry, revision: 2, note: "competitor" });
  const firstReview = await f.run();
  f.model.set.mockImplementationOnce(() => {
    f.model.save({ ...entry, revision: 3, note: "third version" });
    return new Response(null, { status: 409 });
  });
  const outcome = await f.run({
    op: "resolve",
    key: firstReview.conflicts[0]?.key ?? "",
    choice: "local",
  });
  expect(outcome.status).toBe("pending");
  expect(outcome.conflicts[0]).toMatchObject({
    local: "mine",
    remote: "third version",
  });
  expect(f.model.set).toHaveBeenCalledTimes(1);
});

it.each(["bytes", "count"] as const)(
  "preserves the pair if merging the verified local and service images exceeds the Rust %s limit",
  async (limit) => {
    const count = limit === "bytes" ? 64 : 512;
    const text = "x".repeat(513);
    const bytes = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(text),
    );
    const digest = Array.from(new Uint8Array(bytes), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const ref = { ...article.ref, digest };
    const f = await deliveryFixture({ ref, text });
    const note = limit === "bytes" ? "a".repeat(16383) : "";
    await f.notes.change({ ...localNote, start: 512, end: 513, note: "local" });
    const checkpoint = await f.enable();
    const rows = Array.from({ length: count }, (_, i) => ({
      ...entry,
      id: "annotation:" + crypto.randomUUID(),
      start: i,
      end: i + 1,
      note,
      revision: i + 1,
    }));
    f.model.changes.mockImplementation((after) => {
      const entries = rows.slice(after, after + 8);
      return Response.json({
        ...scope,
        ...ref,
        after,
        entries,
        more: after + entries.length < count,
      });
    });
    expect(await f.run()).toEqual({
      status: "full",
      conflicts: [],
      checkpoint,
    });
    expect(f.committed).not.toHaveBeenCalled();
    expect(f.model.set).not.toHaveBeenCalled();
  },
);
