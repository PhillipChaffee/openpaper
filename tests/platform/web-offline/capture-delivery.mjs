import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Send the same frozen snapshot twice from a different browser session.
// The reader must see one publication even if the sender misses the first reply.
export async function deliverSnapshot(
  browser,
  origin,
  credentials,
  reader,
  article,
) {
  const sender = await browser.newContext({ baseURL: origin });
  try {
    const api = sender.request;
    const login = await api.post("/v1/login", { data: credentials });
    assert.equal(login.status(), 200);
    const { csrf, device } = await login.json();
    assert.notEqual(device, reader.device);

    const session = await api.get("/v1/session");
    assert.equal(session.status(), 200);
    const identity = await session.json();
    assert.equal(identity.device, device);
    assert.equal(identity.account, reader.owner);
    assert.equal(identity.library, reader.library);
    const { server, account, library, epoch } = identity;
    const destination = { Connected: { server, account, library } };
    const text = Buffer.from(article.text, "utf8");
    const capture = "capture:" + randomUUID();
    const begin = {
      version: "v1",
      capture,
      destination,
      observed_url: article.url,
      title: article.title,
      kind: "BrowserSnapshot",
      payload: {
        blob: digest(text),
        mime: "text/plain",
        length: text.length,
        chunk_size: 65536,
        status: "Required",
      },
      attachments: [],
      selections: [],
    };
    const frame = JSON.stringify({
      version: "v1",
      payload: { Capture: { Begin: begin } },
    });
    const deliver = async () => {
      const response = await api.post("/v1/captures", {
        data: { frame, epoch, data: text.toString("base64") },
        headers: { "X-CSRF-Token": csrf },
      });
      assert.equal(response.status(), 200, "Accept the connected capture");
      return response.json();
    };
    const first = await deliver();
    const retry = await deliver();
    assert.deepEqual(retry, first, "A retry must return the original receipt");
    const receipt = retry.payload.Receipt;
    assert.equal(receipt.capture, capture);
    assert.equal(receipt.payload_hash, digest(frame));
    assert.deepEqual(receipt.destination, destination);
    assert.match(receipt.item, /^item:[a-f0-9-]{36}$/u);
    return receipt.item;
  } finally {
    await sender.close();
  }
}
