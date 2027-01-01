import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { expect } from "../../../browser/glue/node_modules/playwright/test.mjs";
import { deliverSnapshot } from "./capture-delivery.mjs";
import {
  browseOfflineTags,
  checkPopulatedToolbar,
  tagName,
} from "./organization-browsing.mjs";

// A peer can author these service commands before the reader has editing controls.
async function organize(
  browser,
  origin,
  credentials,
  reader,
  checkpoint,
  first,
  second,
) {
  const peer = await browser.newContext({ baseURL: origin });
  try {
    const login = await peer.request.post("/v1/login", { data: credentials });
    assert.equal(login.status(), 200);
    const { device, csrf } = await login.json();
    assert.notEqual(device, reader.device);
    const session = await peer.request.get("/v1/session");
    assert.equal(session.status(), 200);
    const {
      server,
      account,
      library,
      epoch,
      device: authenticated,
    } = await session.json();
    const destination = { server, account, library };
    assert.equal(authenticated, device);
    assert.deepEqual(destination, checkpoint.destination);
    assert.equal(epoch, checkpoint.epoch);

    const tag = "tag:" + randomUUID();
    const removed = "membership:" + randomUUID();
    const survivor = "membership:" + randomUUID();
    const item = first.id;
    const remove = { command: "RemoveTag", item, tag, observed: [removed] };
    const one = { [item]: first.generation };
    const both = { ...one, [second.id]: second.generation };
    const commands = [
      [{ command: "CreateTag", tag }, {}, "Accepted"],
      [{ command: "AddTag", item, tag, membership: removed }, one, "Accepted"],
      [{ command: "AddTag", item, tag, membership: survivor }, one, "Accepted"],
      [remove, one, "Accepted"],
      [remove, one, "NoOp"],
      [{ command: "Reorder", items: [second.id, item] }, both, "Accepted"],
    ];
    const records = [];
    for (const [index, [command, generations, result]] of commands.entries()) {
      const identity = {
        destination,
        epoch,
        device,
        incarnation: device.replace(/^device:/u, "incarnation:"),
        sequence: index + 1,
        operation: "operation:" + randomUUID(),
        base: [],
      };
      const payload_hash = createHash("sha256")
        .update(JSON.stringify(command))
        .digest("hex");
      const mutation = { version: "v1", identity, payload_hash, command };
      const frame = JSON.stringify({
        version: "v1",
        payload: { Mutation: mutation },
      });
      const reply = await peer.request.post("/v2/mutations", {
        data: { frame, generations },
        headers: { "X-CSRF-Token": csrf },
      });
      assert.equal(reply.status(), 200, command.command);
      const outcome = { operation: identity.operation, payload_hash, result };
      assert.deepEqual(await reply.json(), outcome);
      records.push({ outcome, effect: result === "Accepted" ? command : null });
    }
    const pairing = { destination, epoch, tag, name: tagName };
    const named = await peer.request.post("/v2/tags/name", {
      data: pairing,
      headers: { "X-CSRF-Token": csrf },
    });
    assert.equal(named.status(), 200);
    assert.deepEqual(await named.json(), pairing);
    return { tag, survivor, records };
  } finally {
    await peer.close();
  }
}

// Each click continues the real checkpoint, including the first request after the peer's writes.
async function downloadFrom(page, download, feeds, checkpoint, titles) {
  const before = feeds.length;
  await download.click();
  await expect(page.locator(".folio-stories .folio-title")).toHaveText(titles);
  await expect(page.locator("#download-status")).toHaveText(
    "Available articles downloaded.",
  );
  const events = [];
  let cursor = checkpoint.cursor;
  let position = checkpoint.high_water;
  let last;
  for (const reply of feeds.slice(before)) {
    assert.equal(reply.request().postDataJSON().cursor, cursor);
    assert.equal(reply.status(), 200);
    last = await reply.json();
    assert.equal(last.start, position);
    events.push(...last.events);
    position = last.events.at(-1).position;
    cursor = last.cursor;
  }
  assert.ok(last, "Expected incremental resource pages");
  assert.equal(position, last.high_water);
  return { last, events };
}

export async function downloadOrganization(page, proof) {
  const {
    origin,
    credentials,
    reader,
    article,
    published,
    checkpoint,
    feeds,
    download,
  } = proof;
  const browser = page.context().browser();
  const capture = (source) =>
    deliverSnapshot(browser, origin, credentials, reader, source);
  const second = {
    title: "Organization notebook",
    url: "https://example.invalid/notebook",
    text: "Synthetic article about field notes.",
  };
  const secondId = await capture(second);
  const baseline = await downloadFrom(page, download, feeds, checkpoint, [
    second.title,
    article.title,
  ]);
  const secondPut = baseline.events.find(
    (e) => e.action === "put" && e.kind === "items" && e.id === secondId,
  );
  assert.ok(secondPut, "Expected the second captured item's generation");
  const { tag, survivor, records } = await organize(
    browser,
    origin,
    credentials,
    reader,
    baseline.last,
    published,
    secondPut,
  );
  const later = {
    title: "Later arrival",
    url: "https://example.invalid/later",
    text: "Captured after the peer sorted its reading list.",
  };
  const laterId = await capture(later);
  const titles = [later.title, second.title, article.title];
  const { last, events } = await downloadFrom(
    page,
    download,
    feeds,
    baseline.last,
    titles,
  );
  const typed = events.filter((e) => e.action === "typed").map((e) => e.record);
  assert.deepEqual(typed.at(-1).effect, { command: "Add", item: laterId });
  assert.deepEqual(
    typed
      .slice(0, -1)
      .map(({ outcome, effect }) => ({ outcome, effect: effect ?? null })),
    records,
  );
  await checkPopulatedToolbar(page, tag, titles);
  return {
    tag,
    titles,
    exampleDomainTitles: [second, article, later]
      .filter((story) => new URL(story.url).hostname === "example.invalid")
      .map((story) => story.title),
    cursor: last.cursor,
    feedOrder: [article.id, secondId, laterId],
    organization: {
      order: [secondId, article.id, laterId],
      tags: [tag],
      memberships: [{ item: article.id, tag, observed: [survivor] }],
    },
  };
}

export async function checkOfflineOrganization(page, expected) {
  await expect(page.locator(".folio-stories .folio-title")).toHaveText(
    expected.titles,
  );
  const actual = await page.evaluate(async () => {
    const { openStore, readCheckpoint } = await import("./storage.js");
    const { resourceCheckpoint } = await import("./resources.js");
    const { restore_resources, search_resources } =
      await import("./openpaper_browser.js");
    const db = await openStore("openpaper", () => {});
    try {
      const local = document.querySelector("#saved-account").value;
      const {
        values: [binding],
      } = await readCheckpoint(db, ["library", local], ["binding"]);
      const { saved, cursor, state } = await resourceCheckpoint(
        db,
        JSON.parse(binding),
      );
      const restored = restore_resources(saved, cursor, state);
      try {
        const search = search_resources(
          saved,
          cursor,
          state,
          '"synthetic article"',
        );
        if (!search) throw Error("Expected a valid literal search result");
        try {
          return {
            cursor: restored.cursor,
            items: restored.items,
            restored: restored.organization,
            matches: search.matches,
            searched: search.organization,
          };
        } finally {
          search.free();
        }
      } finally {
        restored.free();
      }
    } finally {
      db.close();
    }
  });
  const organization = JSON.stringify(expected.organization);
  assert.deepEqual(actual, {
    cursor: expected.cursor,
    items: expected.feedOrder,
    restored: organization,
    matches: expected.feedOrder.slice(0, 2),
    searched: organization,
  });
  await browseOfflineTags(page, expected);
  console.log(
    "Organized feed: six peer receipts, later capture, newest-first shelf, and offline Wasm list and search verified.",
  );
}
