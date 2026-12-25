import assert from "node:assert/strict";
import { test } from "node:test";
import { upgradeState, waitForRetiredShell, waitForWaitingShell, watchUpgrade } from "./worker-upgrade.mjs";

const scope = "http://127.0.0.1:1234/reader/";
const diagnosticTimeout = 10;
const never = () => new Promise(() => {});
const reject = () => Promise.reject(Error("missing diagnostic target"));

test("bounded observer and successful snapshots survive unavailable browser evaluations", { timeout: 1000 }, async () => {
  for (const evaluate of [never, reject]) {
    assert.match((await watchUpgrade({ evaluate }, scope, diagnosticTimeout)).unavailable, /timed out|missing diagnostic target/u);
    assert.match((await upgradeState({ evaluate }, scope, false, diagnosticTimeout)).unavailable, /timed out|missing diagnostic target/u);
    let calls = 0;
    const timeline = [];
    await waitForWaitingShell({
      page: { evaluate: () => calls++ === 0 ? Promise.resolve() : evaluate(), waitForFunction: async () => {} },
      scope, timeline, diagnosticTimeout,
    });
    assert.equal(calls, 2);
    assert.match(timeline[0].state.unavailable, /timed out|missing diagnostic target/u);
  }
});

test("waiting-worker failure retains its original cause after stalled or rejected diagnostics", { timeout: 1000 }, async () => {
  const original = Error("actual waiting assertion failed");
  for (const [snapshot, pages] of [[never, reject], [reject, never]]) {
    let calls = 0;
    await assert.rejects(waitForWaitingShell({
      page: {
        evaluate: () => calls++ === 0 ? Promise.resolve() : snapshot(),
        waitForFunction: async () => { throw original; },
      },
      context: { pages }, scope, timeline: [], workerRequests: [], diagnosticTimeout,
    }), (failure) => {
      assert.equal(failure.cause, original);
      assert.match(failure.message, /did not reach its waiting worker/u);
      const details = JSON.parse(failure.message.slice(failure.message.indexOf("{")));
      assert.ok(details.state.unavailable);
      assert.ok(details.pages.unavailable);
      assert.match(failure.message, /timed out/u);
      assert.match(failure.message, /missing diagnostic target/u);
      return true;
    });
  }
});

test("cache-retirement assertion cause survives unserializable diagnostic evidence", async () => {
  const original = Error("actual cache retirement assertion failed");
  const cycle = {};
  cycle.self = cycle;
  await assert.rejects(waitForRetiredShell({
    page: { evaluate: async () => cycle },
    context: { pages: () => [{ url: () => scope, frames: () => [] }] },
    expect: { poll: () => ({ toEqual: async () => { throw original; } }) },
    scope, timeline: [], workerRequests: [], expectedCaches: [], diagnosticTimeout,
  }), (failure) => {
    assert.equal(failure.cause, original);
    assert.match(failure.message, /did not retire/u);
    assert.match(failure.message, /could not be serialized/u);
    return true;
  });
});
