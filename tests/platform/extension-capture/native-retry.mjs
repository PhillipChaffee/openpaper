// Exercise the production popup with a scripted native host disconnect on Chunk.
import assert from "node:assert/strict";

export async function verifyNativeRetry(page) {
  const ctx = await page.context().browser().newContext();
  try {
    const fresh = await ctx.newPage();
    await fresh.addInitScript(() => {
      window.trace = {
        grants: 0,
        ports: 0,
        begins: [],
        destinations: [],
        chunkStops: 0,
        commits: [],
      };
      window.allow = false;
      window.drop = true;
      const receipts = new Map(),
        manifests = new Map();
      function event() {
        const l = new Set();
        return {
          addListener(f) {
            l.add(f);
          },
          removeListener(f) {
            l.delete(f);
          },
          emit(x) {
            for (const f of l) f(x);
          },
        };
      }
      window.browser = {
        permissions: {
          contains: async () => localStorage.nativeGrant === "yes",
          request: async () => {
            trace.grants++;
            if (allow) localStorage.nativeGrant = "yes";
            return allow;
          },
        },
        runtime: {
          connectNative() {
            if (localStorage.nativeGrant !== "yes")
              throw new Error("nativeMessaging permission required");
            trace.ports++;
            const port = {
              onMessage: event(),
              onDisconnect: event(),
              disconnect() {},
              postMessage(f) {
                queueMicrotask(async () => {
                  const op = f.payload.Capture;
                  let r = { version: "v1", status: "pending" };
                  if (op.Status)
                    r = receipts.get(op.Status) || {
                      version: "v1",
                      status: manifests.has(op.Status) ? "pending" : "unknown",
                    };
                  if (op.Begin) {
                    manifests.set(op.Begin.capture, f);
                    trace.begins.push(op.Begin.capture);
                    trace.destinations.push(op.Begin.destination.Local);
                  }
                  if (
                    op.Chunk &&
                    (drop || op.Chunk.capture === window.blocked)
                  ) {
                    trace.chunkStops++;
                    port.onDisconnect.emit();
                    return;
                  }
                  if (op.Commit) {
                    const m = manifests.get(op.Commit),
                      h = await crypto.subtle.digest(
                        "SHA-256",
                        new TextEncoder().encode(JSON.stringify(m)),
                      );
                    r = {
                      version: "v1",
                      payload: {
                        Receipt: {
                          version: "v1",
                          capture: op.Commit,
                          item: "item:" + crypto.randomUUID(),
                          destination: m.payload.Capture.Begin.destination,
                          payload_hash: Array.from(new Uint8Array(h), (b) =>
                            b.toString(16).padStart(2, "0"),
                          ).join(""),
                        },
                      },
                    };
                    receipts.set(op.Commit, r);
                    trace.commits.push(op.Commit);
                  }
                  port.onMessage.emit(r);
                });
              },
            };
            return port;
          },
        },
      };
    });
    await fresh.goto(page.url());
    const save = fresh.locator("form button"),
      retry = fresh.locator("#retry"),
      address = fresh.locator("input[type=url]"),
      desktop = fresh.locator("#desktop"),
      status = fresh.locator("#capture-result output");
    const library = "library:550e8400-e29b-41d4-a716-446655440000";
    await fresh.getByText("Other save options", { exact: true }).click();
    await address.fill("https://example.org/review");
    await desktop.fill(library);
    await fresh.evaluate(() => {
      window.allow = true;
    });
    await save.click();
    await fresh.waitForFunction(
      () =>
        window.trace.chunkStops === 1 &&
        document.querySelector("#capture-result output").textContent.includes("retry"),
    );
    assert.equal(await retry.isVisible(), true);
    assert.equal(await save.isDisabled(), true);
    const id = await fresh.evaluate(() => window.trace.begins[0]);
    assert.ok((await status.textContent()).includes(id));
    assert.ok((await status.textContent()).includes(library));
    await fresh.reload();
    await fresh.waitForFunction(
      () =>
        window.trace.chunkStops === 1 &&
        document.querySelector("#capture-result output").textContent,
    );
    assert.equal(
      await retry.isVisible(),
      true,
      "reopened popup must restore Retry during a persistent host outage",
    );
    assert.equal(await save.isDisabled(), true);
    assert.ok((await status.textContent()).includes(id));
    assert.ok((await status.textContent()).includes(library));
    await fresh.getByText("Other save options", { exact: true }).click();
    await desktop.fill("library:22222222-2222-4222-8222-222222222222");
    await address.fill("https://example.org/replacement");
    await fresh.locator("form").evaluate((form) => form.requestSubmit());
    await retry.click();
    await fresh.waitForFunction(
      () =>
        window.trace.chunkStops === 2 &&
        !document.querySelector("#retry").disabled,
    );
    assert.equal(await retry.isVisible(), true);
    assert.equal(await save.isDisabled(), true);
    await fresh.evaluate(() => {
      window.drop = false;
    });
    await retry.click();
    await fresh.waitForFunction(() =>
      document
        .querySelector("#capture-result output")
        .textContent.includes("Saved in desktop library"),
    );
    const trace = await fresh.evaluate(() => window.trace);
    assert.deepEqual(trace.begins, [id, id, id]);
    assert.deepEqual(trace.destinations, [library, library, library]);
    assert.deepEqual(trace.commits, [id]);
    assert.equal(trace.grants, 0);
    assert.equal(await fresh.locator("#receipts li").count(), 1);
    assert.equal(await retry.isVisible(), false);
    assert.equal(await save.isEnabled(), true);
    const secondLibrary = "library:22222222-2222-4222-8222-222222222222";
    const ids = await fresh.evaluate(
      async ([one, two]) => {
        const { openLibrary } = await import("./client.js");
        const { stagePage } = await import("./extension-capture.js");
        const { db } = await openLibrary();
        try {
          return [
            await stagePage(
              db,
              { desktop: one },
              { url: "https://example.org/first" },
            ),
            await stagePage(
              db,
              { desktop: two },
              { url: "https://example.org/second" },
            ),
          ];
        } finally {
          db.close();
        }
      },
      [library, secondLibrary],
    );
    await fresh.reload();
    await fresh.waitForFunction(
      () =>
        window.trace.chunkStops === 2 &&
        !document.querySelector("#retry").hidden,
    );
    for (const value of [...ids, library, secondLibrary])
      assert.ok((await status.textContent()).includes(value));
    await fresh.evaluate((id) => {
      window.drop = false;
      window.blocked = id;
    }, ids[1]);
    await retry.click();
    await fresh.waitForFunction(
      () =>
        window.trace.commits.length === 1 &&
        !document.querySelector("#retry").disabled,
    );
    assert.equal(await retry.isVisible(), true);
    assert.equal(await save.isDisabled(), true);
    assert.ok((await status.textContent()).includes(ids[1]));
    assert.ok((await status.textContent()).includes(secondLibrary));
    await fresh.evaluate(() => {
      window.blocked = undefined;
    });
    await retry.click();
    await fresh.waitForFunction(
      () =>
        window.trace.commits.length === 2 &&
        !document.querySelector("#page").disabled,
    );
    assert.deepEqual(await fresh.evaluate(() => window.trace.commits), ids);
    const records = await fresh.evaluate(async () => {
      const { openLibrary, replay } = await import("./client.js");
      const { db } = await openLibrary();
      try {
        return (await replay(db)).map(
          (bytes) =>
            JSON.parse(new TextDecoder().decode(bytes)).payload.Receipt,
        );
      } finally {
        db.close();
      }
    });
    assert.equal(records.length, 3);
    assert.equal(new Set(records.map((r) => r.item)).size, 3);
    for (const [capture, destination] of [
      [id, library],
      [ids[0], library],
      [ids[1], secondLibrary],
    ]) {
      assert.deepEqual(
        records
          .filter((r) => r.capture === capture)
          .map((r) => r.destination.Local),
        [destination],
      );
    }
    const revoked = await fresh.evaluate(async (library) => {
      const { openLibrary } = await import("./client.js"),
        { stagePage } = await import("./extension-capture.js"),
        { db } = await openLibrary();
      try {
        const id = await stagePage(
          db,
          { desktop: library },
          { url: "https://example.org/revoked" },
        );
        localStorage.removeItem("nativeGrant");
        return id;
      } finally {
        db.close();
      }
    }, library);
    await fresh.reload();
    await fresh.waitForFunction(() => !document.querySelector("#retry").hidden);
    assert.equal(await fresh.evaluate(() => window.trace.grants), 0);
    await retry.click();
    await fresh.waitForFunction(
      () => !document.querySelector("#retry").disabled,
    );
    assert.equal(
      await fresh.evaluate(() => window.trace.grants),
      1,
      "manual retry must request the missing grant",
    );
    assert.ok((await status.textContent()).includes(revoked));
    assert.ok((await status.textContent()).includes(library));
    assert.equal(await retry.isVisible(), true);
    assert.equal(await save.isDisabled(), true);
    await fresh.evaluate(() => {
      window.allow = true;
      window.drop = false;
    });
    await retry.click();
    await fresh.waitForFunction(
      () => !document.querySelector("#page").disabled,
    );
    assert.deepEqual(await fresh.evaluate(() => window.trace.commits), [
      revoked,
    ]);
    assert.deepEqual(await fresh.evaluate(() => window.trace.destinations), [
      library,
    ]);
    assert.equal(await fresh.locator("#receipts li").count(), 4);
    await fresh.evaluate(() => localStorage.removeItem("nativeGrant"));
    await fresh.getByText("Other save options", { exact: true }).click();
    await address.fill("https://example.org/local-only");
    await desktop.fill("");
    await save.click();
    await fresh.waitForFunction(() =>
      document
        .querySelector("#capture-result output")
        .textContent.includes("Saved in extension library"),
    );
    assert.equal(await fresh.evaluate(() => window.trace.grants), 2);
  } finally {
    await ctx.close();
  }
}
