// Run with node tests/contracts/capture-receipt.mjs. Use the browser Wasm
// bindings and a fresh in-memory server without opening a network listener.
import { createRequire } from "node:module";
import { packageModules } from "../../browser/glue/package-modules.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { browserStoreBinary } from "../platform/web-offline/wasm.mjs";

// CI reuses the bindings produced by the browser package's pretest script.
if (!process.argv.includes("--use-built-wasm"))
  await import("../platform/web-offline/build.mjs");

const { default: initialize, CapturePlan } =
  await import("../../target/browser-store/openpaper_browser.js");
await initialize({ module_or_path: browserStoreBinary() });

function exchange(test) {
  const output = execFileSync(
    "cargo",
    [
      "test",
      "--locked",
      "-p",
      "openpaper-server",
      "--test",
      "protocol_faults",
      "--",
      "--exact",
      "plaintext::" + test,
      "--nocapture",
    ],
    {
      cwd: new URL("../../", import.meta.url),
      env: { ...process.env, OPENPAPER_TEST_CAPTURE_INTEROP: "1" },
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  const exchanges = [...output.matchAll(/^capture-interop (.+)$/gm)];
  assert.equal(exchanges.length, 1);
  return JSON.parse(exchanges[0][1]);
}
const { begin, changed, first, retry } = exchange(
  "routed_capture_replays_exact_frame_and_charges_once_per_request",
);
assert.equal(first, retry);
assert.notEqual(begin, changed);
assert.deepEqual(JSON.parse(begin), JSON.parse(changed));

const destination = JSON.stringify(
  JSON.parse(begin).payload.Capture.Begin.destination,
);
const encoder = new TextEncoder();
const original = new CapturePlan(encoder.encode(begin), destination);
const reformatted = new CapturePlan(encoder.encode(changed), destination);
try {
  const receipt = encoder.encode(retry);
  original.verify_receipt(encoder.encode(first));
  original.verify_receipt(receipt);
  assert.throws(() => reformatted.verify_receipt(receipt), /does not match/);
} finally {
  original.free();
  reformatted.free();
}

// Exercise packaged browser modules with the locked IndexedDB test implementation.
// Each page retains the JSON bytes produced by the in-process server.
createRequire(new URL("../../browser/glue/package.json", import.meta.url))(
  "fake-indexeddb/auto",
);
await packageModules(new URL("../../target/browser-store/", import.meta.url), [
  "web",
]);
const { openStore } = await import("../../target/browser-store/storage.js");
const { prepareResourcePoll, applyResourcePage, readResources } =
  await import("../../target/browser-store/web.js");
const {
  device,
  epoch,
  items,
  default: unbounded,
  pages,
} = exchange("second_browser_reads_large_captures_in_bounded_pages");
const remote = JSON.parse(destination).Connected;
const binding = {
  local: remote.library,
  remote,
  epoch,
  device,
  incarnation: epoch,
  last_sequence: 0,
};
const max = 1024 * 1024;
assert.equal(new Set(items).size, 5);
const oversized = encoder.encode(unbounded);
assert.ok(oversized.byteLength > max);

const expectedEvents = JSON.parse(unbounded).events;
assert.deepEqual(
  pages.map((sequence) => sequence.length),
  [5, 6, 2],
);
for (const [index, sequence] of pages.entries()) {
  const open = () => openStore("interop-" + index, () => {});
  let db = await open();
  try {
    const start = await prepareResourcePoll(db, binding);
    await assert.rejects(
      applyResourcePage(db, { ...start, frame: oversized }),
      /Oversized resource page/,
    );
    assert.equal((await readResources(db, binding)).generation, 0);
    let position = 0;
    let cursor = null;
    for (const [step, { poll, body }] of sequence.entries()) {
      const selected = await prepareResourcePoll(db, binding);
      const request = JSON.parse(new TextDecoder().decode(selected.body));
      assert.deepEqual(request, { epoch, cursor, limit: 2, bounded_limit: 64 });
      if (index === 2) {
        assert.deepEqual(request, poll);
      } else {
        // Older servers consume only these fields. The split fixture caps its first poll at one.
        const limit = index === 1 && step === 0 ? 1 : request.limit;
        assert.deepEqual(
          { epoch: request.epoch, cursor: request.cursor, limit },
          poll,
        );
      }
      assert.equal(selected.expectedGeneration, step);
      const frame = encoder.encode(body);
      assert.ok(frame.byteLength <= max);
      await applyResourcePage(db, { ...selected, frame });
      db.close();
      db = await open();
      const page = JSON.parse(body);
      cursor = page.cursor;
      if (index === 2) assert.equal(page.events.length, step === 0 ? 8 : 2);
      const end = position + page.events.length;
      assert.deepEqual(page.events, expectedEvents.slice(position, end));
      position = end;
      const confirmed = Math.floor(position / 2);
      const view = await readResources(db, binding, items[confirmed]);
      assert.equal(view.position, position);
      assert.equal(view.typedPosition, confirmed);
      assert.equal(view.generation, step + 1);
      assert.equal(view.text, undefined);
      assert.deepEqual(view.items, items.slice(0, confirmed));
    }
    assert.equal(position, 2 * items.length);
    for (const [offset, item] of items.entries()) {
      const { text } = await readResources(db, binding, item);
      assert.ok(
        text === String(offset + 1) + " 雪 😀 e\u0301\n" + "x".repeat(230_000),
        "exact capture text",
      );
    }
  } finally {
    db.close();
  }
}
console.log(
  "Verified V2 default bytes",
  oversized.byteLength,
  "bounded and split pages",
  pages.map((sequence) => sequence.length),
);
