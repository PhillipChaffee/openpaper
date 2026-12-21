export async function checkStore() {
  const { openStore, commitRows, readRow } = await import("/storage.js");
  const db = await openStore("test", () => {
    throw Error("unexpected blocked upgrade");
  });
  const check = (condition) => {
    if (!condition) throw Error("transaction assertion failed");
  };
  const scope = ["local", "library"];
  const commit = (revision, rows) =>
    commitRows(db, scope, { expected: revision, rows });
  const receipt = await commit(0, [
    ["intent", "one"],
    ["cursor", "first"],
  ]);
  check(receipt.revision === 1 && receipt.durability === "strict");
  await commit(1, [
    ["intent", "changed"],
    ["bad", () => 0],
  ]).then(
    () => {
      throw Error("unexpected commit");
    },
    () => {},
  );
  check((await readRow(db, scope, "intent")) === "one");
  const racing = await Promise.allSettled([
    commit(1, [["cursor", "next"]]),
    commit(1, [["cursor", "next"]]),
  ]);
  check(racing.filter((r) => r.status === "fulfilled").length === 1);
  db.close();
  const reopened = await openStore("test", () => {});
  check((await readRow(reopened, scope, "cursor")) === "next");
  check(
    (await readRow(reopened, ["other", "library"], "intent")) === undefined,
  );
  const upgraded = await new Promise((resolve, reject) => {
    const request = indexedDB.open("test", 2);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  check((await readRow(upgraded, scope, "intent")) === "one");
  let incompatible = false;
  try {
    await openStore("test", () => {});
  } catch (error) {
    incompatible = error.name === "VersionError";
  }
  check(incompatible);
  upgraded.close();
  reopened.close();
}

export async function checkWasm() {
  const { openStore, readRow } = await import("/storage.js");
  const { applyEdit, applyPage, capture, initializeStore } =
    await import("/web.js");
  await initializeStore();
  const db = await openStore("commands", () => {});
  const fixtures = (await (await fetch("/frames")).text()).trim().split("\n");
  const first = (find) => fixtures.find((s) => find(JSON.parse(s).payload));
  const mutation = JSON.parse(first((p) => p.Mutation)).payload.Mutation;
  const begin = first((p) => p.Capture?.Begin);
  const manifest = JSON.parse(begin).payload.Capture.Begin;
  const id = mutation.identity;
  const library = id.destination.library;
  const binding = {
    local: library,
    remote: id.destination,
    epoch: id.epoch,
    device: id.device,
    incarnation: id.incarnation,
    last_sequence: 0,
  };
  const check = (c) => {
    if (!c) throw Error("Wasm persistence assertion failed");
  };
  const bytes = (s) => new TextEncoder().encode(s);
  const reject = async (action) => {
    let rejected = false;
    try {
      await action;
    } catch {
      rejected = true;
    }
    check(rejected);
  };
  const edit = await applyEdit(db, {
    library,
    binding,
    command: mutation.command,
    identity: id,
  });
  check(edit.revision === 1n);
  const retry = await applyEdit(db, {
    library,
    binding: { ...binding, last_sequence: 1 },
    command: mutation.command,
    identity: id,
  });
  check(retry.replay);
  await reject(
    applyEdit(db, {
      library,
      binding: { ...binding, last_sequence: 1 },
      command: { command: "Reorder", items: [] },
      identity: id,
    }),
  );
  const remote = { Connected: id.destination };
  const changed = JSON.parse(begin);
  changed.payload.Capture.Begin.destination = remote;
  const source = [new Blob(["abc"])];
  await reject(
    capture(db, {
      destination: remote,
      begin: bytes(JSON.stringify(changed)),
      item: mutation.command.item,
      blobs: [],
    }),
  );
  const queued = await capture(db, {
    destination: remote,
    begin: bytes(JSON.stringify(changed)),
    item: mutation.command.item,
    blobs: source,
  });
  check(queued.status === "queued" && !queued.receipt);
  await reject(
    capture(db, {
      destination: manifest.destination,
      begin: bytes(begin),
      item: mutation.command.item,
      blobs: source,
    }),
  );
  const local = await openStore("local-capture", () => {});
  const saved = await capture(local, {
    destination: manifest.destination,
    begin: bytes(begin),
    item: mutation.command.item,
    blobs: source,
  });
  await reject(
    capture(local, {
      destination: remote,
      begin: bytes(JSON.stringify(changed)),
      item: mutation.command.item,
      blobs: source,
    }),
  );
  check(saved.status === "local-intake" && saved.receipt.byteLength > 0);
  check(
    (
      await capture(local, {
        destination: manifest.destination,
        begin: bytes(begin),
        item: mutation.command.item,
        blobs: [],
      })
    ).hash === saved.hash,
  );
  await reject(
    capture(local, {
      destination: manifest.destination,
      begin: bytes(begin + " "),
      item: mutation.command.item,
      blobs: source,
    }),
  );
  const changes = first((p) => p.Changes);
  await applyPage(db, { binding, expectedCursor: null, frame: bytes(changes) });
  await reject(
    applyPage(db, { binding, expectedCursor: null, frame: bytes(changes) }),
  );
  const stored = await readRow(
    db,
    ["library", library],
    "outbox/" + id.operation,
  );
  check(stored.bytes.length > 0 && stored.hash.length === 64);
  db.close();
  local.close();
  await checkAccountSwitch(mutation, binding, changes);
}

// Remote library and operation IDs can collide across accounts. Each local
// replica has its own LibraryId, binding, optimistic image and pending request.
async function checkAccountSwitch(mutation, bindingA, changes) {
  const { openStore, readRow } = await import("/storage.js");
  const { applyEdit, applyPage, selectReplica } = await import("/web.js");
  const second = "22222222-2222-4222-8222-222222222222";
  const bindingB = {
    ...bindingA,
    local: "library:" + second,
    remote: { ...bindingA.remote, account: "account:" + second },
  };
  const edit = (binding, item, last_sequence = 0) => ({
    library: binding.local,
    binding: { ...binding, last_sequence },
    command: { command: "Add", item },
    identity: { ...mutation.identity, destination: binding.remote },
  });
  const a = edit(bindingA, mutation.command.item);
  const b = edit(bindingB, "item:" + second);
  const pendingKey = "outbox/" + a.identity.operation;
  const open = () => openStore("account-switch", () => {});
  const row = (db, binding, key) =>
    readRow(db, ["library", binding.local], key);
  const assert = (value, message) => {
    if (!value) throw Error(message);
  };
  const cachePage = async (db, binding, cursor, expectedCursor) => {
    const frame = JSON.parse(changes);
    frame.payload.Changes.cursor = cursor;
    const record = await row(db, binding, pendingKey);
    const {
      payload: { Mutation: accepted },
    } = JSON.parse(new TextDecoder().decode(record.bytes));
    const change = frame.payload.Changes.changes[0];
    change.effect = accepted.command;
    change.outcome.payload_hash = accepted.payload_hash;
    return applyPage(db, {
      binding,
      expectedCursor,
      frame: new TextEncoder().encode(JSON.stringify(frame)),
    });
  };
  let db = await open();
  try {
    await applyEdit(db, a);
    await cachePage(db, bindingA, "cursor-A", null);
    const before = await row(db, bindingA, pendingKey);
    const imageA = await row(db, bindingA, "state");
    db.close();
    db = await open();
    assert(!(await row(db, bindingB, "state")), "B inherited A's cache");
    assert(!(await row(db, bindingB, pendingKey)), "B inherited A's edit");
    await applyEdit(db, b);
    await cachePage(db, bindingB, "cursor-B", null);
    const pendingB = await row(db, bindingB, pendingKey);
    const decoder = new TextDecoder();
    const request = (record) =>
      JSON.parse(decoder.decode(record.bytes)).payload.Mutation;
    const frozenB = request(pendingB);
    assert(
      frozenB.identity.destination.account === bindingB.remote.account &&
        frozenB.command.item === b.command.item,
      "Wrong B request",
    );
    db.close();
    db = await open();
    const select = (local, destination) =>
      selectReplica(db, { local, destination }, a.identity.operation);
    const activeB = await select(bindingB.local, bindingB.remote);
    let staleRejected = false;
    try {
      await select(bindingA.local, bindingB.remote);
    } catch (error) {
      staleRejected =
        error.message === "Replica does not belong to the selected destination";
    }
    assert(staleRejected, "B session accepted stale A selection");
    let staleWriteRejected = false;
    try {
      await applyEdit(db, { ...a, binding: activeB.binding });
    } catch {
      staleWriteRejected = true;
    }
    assert(staleWriteRejected, "Stale A edit used the active B binding");
    const activeA = await select(bindingA.local, bindingA.remote);
    assert(
      activeA.cursor === "cursor-A" && activeB.cursor === "cursor-B",
      "Foreign confirmed cursor",
    );
    // OPC1 snapshots contain a four-byte type and 64-byte digest before the JSON.
    const confirmedItems = (selected) =>
      JSON.parse(decoder.decode(selected.state.bytes.subarray(68))).items.map(
        (item) => item.id,
      );
    assert(
      JSON.stringify(confirmedItems(activeA)) ===
        JSON.stringify([a.command.item]),
      "Foreign A projection",
    );
    assert(
      JSON.stringify(confirmedItems(activeB)) ===
        JSON.stringify([b.command.item]),
      "Foreign B projection",
    );
    assert(
      request(activeB.pending).command.item === b.command.item,
      "Selector returned foreign B intent",
    );
    const restored = activeA.pending;
    const frozenA = request(restored);
    assert(
      frozenA.identity.destination.account === bindingA.remote.account &&
        frozenA.command.item === a.command.item,
      "Wrong A request after switch",
    );
    assert(
      decoder.decode(before.bytes) === decoder.decode(restored.bytes) &&
        before.hash === restored.hash,
      "A's frozen edit changed",
    );
    const reopened = await row(db, bindingA, "state");
    assert(
      reopened.revision === imageA.revision &&
        reopened.bytes.toString() === imageA.bytes.toString(),
      "A's cached image changed",
    );
    const retry = await applyEdit(
      db,
      edit(activeA.binding, a.command.item, activeA.binding.last_sequence),
    );
    assert(
      retry.replay && retry.revision === 1n,
      "A edit duplicated after reopen",
    );
  } finally {
    db.close();
  }
}

export async function checkLargeCapture() {
  const { openStore, readRow } = await import("/storage.js");
  const { capture } = await import("/web.js");
  const fixtures = (await (await fetch("/frames")).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).payload);
  const manifest = structuredClone(
    fixtures.find((p) => p.Capture?.Begin).Capture.Begin,
  );
  const remote = fixtures.find((p) => p.Mutation).Mutation;
  manifest.destination = { Connected: remote.identity.destination };
  manifest.kind = "UrlRequest";
  manifest.observed_url = "https://source.invalid/";
  const size = 100 * 1024 * 1024;
  const input = new Uint8Array(size);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  manifest.payload = {
    ...manifest.payload,
    length: size,
    chunk_size: 65536,
    blob: Array.from(hash, (x) => x.toString(16).padStart(2, "0")).join(""),
  };
  const db = await openStore("large-blob", () => {});
  const queued = await capture(db, {
    destination: manifest.destination,
    begin: new TextEncoder().encode(
      JSON.stringify({
        version: "v1",
        payload: { Capture: { Begin: manifest } },
      }),
    ),
    item: remote.command.item,
    blobs: [new Blob([input])],
  });
  const address = remote.identity.destination;
  const stored = await readRow(
    db,
    ["capture", address.server, address.account, address.library],
    "blob/" + manifest.payload.blob,
  );
  db.close();
  if (queued.status !== "queued" || stored.size !== size)
    throw Error("Large blob was not committed");
}
