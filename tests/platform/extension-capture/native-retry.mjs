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
          request: async () => {
            trace.grants++;
            return allow;
          },
        },
        runtime: {
          connectNative() {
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
                  if (op.Chunk && drop) {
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
      status = fresh.locator("output");
    const library = "library:550e8400-e29b-41d4-a716-446655440000";
    await address.fill("https://example.org/review");
    await desktop.fill(library);
    await fresh.evaluate(() => {
      window.allow = true;
    });
    await save.click();
    await fresh.waitForFunction(
      () =>
        window.trace.chunkStops === 1 &&
        document.querySelector("output").textContent.includes("retry"),
    );
    assert.equal(await retry.isVisible(), true);
    assert.equal(await save.isDisabled(), true);
    const id = await fresh.evaluate(() => window.trace.begins[0]);
    assert.ok((await status.textContent()).includes(id));
    assert.ok((await status.textContent()).includes(library));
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
        .querySelector("output")
        .textContent.includes("Saved in desktop library"),
    );
    const trace = await fresh.evaluate(() => window.trace);
    assert.deepEqual(trace.begins, [id, id, id]);
    assert.deepEqual(trace.destinations, [library, library, library]);
    assert.deepEqual(trace.commits, [id]);
    assert.equal(trace.grants, 1);
    assert.equal(await fresh.locator("#receipts li").count(), 1);
    assert.equal(await retry.isVisible(), false);
    assert.equal(await save.isEnabled(), true);
  } finally {
    await ctx.close();
  }
}
