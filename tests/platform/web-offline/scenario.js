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
