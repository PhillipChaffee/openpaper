import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  discardConnectedCapture,
  readPendingCapture,
  sendConnectedCapture,
  stageConnectedCapture,
} from "./connected-capture";
import type { Wire } from "./generated/wire";
import { requestBody } from "./connected-capture-wire";
import { commitRows, openStore, readCheckpoint } from "./storage";
import { initializeStore } from "./web";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";

await initializeStore({ module_or_path: browserStoreBinary() });
const uuid = "99999999-9999-4999-8999-999999999999";
const identity = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};
const item = "item:" + uuid;
const scope = [
  "connected-plaintext",
  identity.server,
  identity.account,
  identity.library,
  identity.epoch,
];
const token = "synthetic-grant";
const fetcher = vi.fn<typeof fetch>();
const form = { text: "Something to read.", title: "First" };
const view = { identity, check: vi.fn<() => void>() };
let db: IDBDatabase;
let grant: string;

beforeEach(async () => {
  db = await openStore(crypto.randomUUID(), () => {});
  view.check.mockReset();
  grant = token;
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ device: identity.device, csrf: grant }),
  });
  vi.stubGlobal("fetch", fetcher.mockReset());
});

afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

/** Build a server acknowledgement bound independently to the delivered bytes.
 * @param options - Request arguments delivered to fake fetch.
 * @returns Successful receipt response naming one synthetic item.
 */
async function acknowledge(options?: RequestInit) {
  if (typeof options?.body !== "string") throw Error("Missing request body");
  const { frame } = JSON.parse(options.body) as { frame: string };
  const { payload } = JSON.parse(frame) as {
    payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } };
  };
  const { capture, destination } = payload.Capture.Begin;
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(frame),
  );
  const payload_hash = [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return Response.json({
    version: "v1",
    payload: {
      Receipt: { version: "v1", destination, capture, item, payload_hash },
    },
  });
}

/** Hold the HTTP reply until a second tab has reached its competing transition.
 * @returns Explicitly releasable transport barrier.
 */
function pauseDelivery() {
  let resume = () => {};
  const barrier = new Promise<void>((resolve) => {
    resume = resolve;
  });
  fetcher.mockImplementation(async (path, input) => {
    if (path === "/v1/session") return Response.json(identity);
    const response = await acknowledge(input);
    await barrier;
    return response;
  });
  return resume;
}

it("stages and discards one exact pending capture under concurrent tab generations", async () => {
  const proposals = await Promise.allSettled([
    stageConnectedCapture(db, view, form),
    stageConnectedCapture(db, view, { ...form, title: "Competing draft" }),
  ]);
  expect(proposals.map(({ status }) => status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  const selected = await readPendingCapture(db, view);
  expect(selected).toBeDefined();
  const id = selected?.id ?? "";
  const discards = await Promise.allSettled([
    discardConnectedCapture(db, view, id),
    discardConnectedCapture(db, view, id),
  ]);
  expect(discards.map(({ status }) => status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  const fresh = await stageConnectedCapture(db, view, form);
  await expect(discardConnectedCapture(db, view, id)).rejects.toThrow(
    "changed",
  );
  fetcher.mockResolvedValueOnce(Response.json(identity));
  await expect(sendConnectedCapture(db, view, id)).rejects.toThrow("changed");
  expect(await readPendingCapture(db, view)).toEqual(fresh);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("coalesces the committed receipt after two tabs deliver exactly the same pending bytes", async () => {
  const selected = await stageConnectedCapture(db, view, form);
  const resume = pauseDelivery();
  const first = sendConnectedCapture(db, view, selected.id);
  const second = sendConnectedCapture(db, view, selected.id);
  try {
    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(4);
    });
  } finally {
    resume();
  }
  await expect(Promise.all([first, second])).resolves.toEqual([item, item]);
  const posts = fetcher.mock.calls.filter(([path]) => path === "/v1/captures");
  expect(posts).toHaveLength(2);
  expect(posts[0]?.[1]?.body).toBe(posts[1]?.[1]?.body);
  const secondDraft = await stageConnectedCapture(db, view, form);
  expect(await sendConnectedCapture(db, view, selected.id)).toBe(item);
  expect(await readPendingCapture(db, view)).toEqual(secondDraft);
  expect(await sendConnectedCapture(db, view, secondDraft.id)).toBe(item);
  expect(await readPendingCapture(db, view)).toBeUndefined();
});

it("cannot clear a newer pending capture when an abandoned delivery finally replies", async () => {
  const selected = await stageConnectedCapture(db, view, form);
  const resume = pauseDelivery();
  const sending = sendConnectedCapture(db, view, selected.id);
  const rejected = expect(sending).rejects.toThrow("generation changed");
  try {
    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
    await discardConnectedCapture(db, view, selected.id);
    const fresh = await stageConnectedCapture(db, view, {
      ...form,
      title: "Newer",
    });
    resume();
    await rejected;
    expect(await readPendingCapture(db, view)).toEqual(fresh);
  } finally {
    resume();
  }
});

it("keeps pending bytes when a view or CSRF grant is superseded after a server reply", async () => {
  const selected = await stageConnectedCapture(db, view, form);
  fetcher.mockResolvedValueOnce(Response.json(identity));
  fetcher.mockImplementationOnce(async (_, input) => {
    const response = await acknowledge(input);
    grant = "new-device-grant";
    return response;
  });
  await expect(sendConnectedCapture(db, view, selected.id)).rejects.toThrow(
    "Session changed",
  );
  expect(await readPendingCapture(db, view)).toEqual(selected);
  grant = token;
  fetcher.mockResolvedValueOnce(Response.json(identity));
  fetcher.mockImplementationOnce(async (_, input) => {
    const response = await acknowledge(input);
    view.check.mockImplementation(() => {
      throw Error("superseded");
    });
    return response;
  });
  await expect(sendConnectedCapture(db, view, selected.id)).rejects.toThrow(
    "superseded",
  );
  view.check.mockReset();
  expect(await readPendingCapture(db, view)).toEqual(selected);
});

it("fences atomic stage and discard transitions even if the view changes after reading", async () => {
  view.check
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw Error("superseded");
    });
  await expect(stageConnectedCapture(db, view, form)).rejects.toThrow(
    "superseded",
  );
  expect(await readPendingCapture(db, view)).toBeUndefined();
  const selected = await stageConnectedCapture(db, view, form);
  view.check
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw Error("superseded");
    });
  await expect(discardConnectedCapture(db, view, selected.id)).rejects.toThrow(
    "superseded",
  );
  expect(await readPendingCapture(db, view)).toEqual(selected);
});

it("rejects corrupted frozen plaintext when reopening or delivering the pending row", async () => {
  const selected = await stageConnectedCapture(db, view, form);
  const { generation, values } = await readCheckpoint(db, scope, ["pending"]);
  const frozen = values[0] as { begin: Uint8Array; bytes: Uint8Array };
  await commitRows(db, scope, {
    expected: generation,
    rows: [
      [
        "pending",
        {
          ...frozen,
          bytes: new TextEncoder().encode(
            form.text.replace("Something", "Different"),
          ),
        },
      ],
    ],
  });
  await expect(readPendingCapture(db, view)).rejects.toBeDefined();
  fetcher.mockResolvedValueOnce(Response.json(identity));
  await expect(
    sendConnectedCapture(db, view, selected.id),
  ).rejects.toBeDefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
  await discardConnectedCapture(db, view, selected.id);
  expect(await readPendingCapture(db, view)).toBeUndefined();
  fetcher.mockResolvedValueOnce(Response.json(identity));
  await expect(sendConnectedCapture(db, view, selected.id)).rejects.toThrow(
    "changed",
  );
});

it("refuses stored manifest mutations outside the signed-in plaintext form contract", async () => {
  await stageConnectedCapture(db, view, form);
  const { values } = await readCheckpoint(db, scope, ["pending"]);
  const frozen = values[0] as { begin: Uint8Array; bytes: Uint8Array };
  const frame = JSON.parse(new TextDecoder().decode(frozen.begin)) as {
    payload: { Capture: { Begin: Wire["CaptureEnvelopeV1"] } };
  };
  const original = frame.payload.Capture.Begin;
  const mutations: Partial<Wire["CaptureEnvelopeV1"]>[] = [
    { kind: "BrowserSnapshot" },
    { payload: { ...original.payload, mime: "text/html" } },
    { payload: { ...original.payload, status: "Optional" } },
    { attachments: [original.payload] },
    { selections: [{ range: ["0", "1"], quote: "S" }] },
    { title: null },
    { observed_url: " https://example.test " },
  ];
  for (const mutation of mutations) {
    const { generation } = await readCheckpoint(db, scope, []);
    frame.payload.Capture.Begin = { ...original, ...mutation };
    await commitRows(db, scope, {
      expected: generation,
      rows: [
        [
          "pending",
          {
            ...frozen,
            begin: new TextEncoder().encode(JSON.stringify(frame)),
          },
        ],
      ],
    });
    await expect(readPendingCapture(db, view)).rejects.toBeDefined();
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("bounds the entire serialized HTTP envelope independently of source validation", () => {
  expect(() =>
    requestBody(identity, {
      begin: new TextEncoder().encode("x".repeat(4_194_304)),
      bytes: new Uint8Array(0),
    }),
  ).toThrow("request limit");
});

it("rejects malformed linked origins and absent or credential-bearing sources", async () => {
  const linked = { ...view, linkedOrigin: "https://reader.example" };
  const article = { ...form, url: "https://source.example" };
  for (const linkedOrigin of [
    "https://reader.example/",
    "ftp://reader.example",
    "https://user@reader.example",
    "invalid",
  ])
    await expect(
      stageConnectedCapture(db, { ...linked, linkedOrigin }, article),
    ).rejects.toBeDefined();
  await expect(stageConnectedCapture(db, linked, form)).rejects.toBeDefined();
  await expect(
    stageConnectedCapture(db, linked, {
      ...article,
      url: "https://user:pass@source.example",
    }),
  ).rejects.toBeDefined();
});
