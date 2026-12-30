import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { withinBrowserTimeout } from "../extension-capture/browser-timeout.mjs";

// Compare packaged assets to the inventory read at startup by the Rust service.
export async function checkInventory(root) {
  const file = "reader-assets.json";
  const inventory = JSON.parse(await readFile(join(root, file), "utf8"));
  const names = inventory.map((entry) => entry.path);
  assert.deepEqual([...names, file].sort(), (await readdir(root)).sort());
  assert.ok(names.includes("sw.js") && names.includes("index.html"));
  const fonts = [
    [
      "dm-sans.woff2",
      "1bb6b63b6ed0c19c6409557d6c926b6f391f8b17a0d1fcf26e8635d69433f876",
    ],
    [
      "newsreader.woff2",
      "d04b5b6a934494e5edf6cc6a4fcf32bb2bdd62d7fe9d0c798e09c0184fcb8f29",
    ],
  ];
  const notices = await readFile(join(root, "reader-dependencies.txt"), "utf8");
  for (const [font, sha256] of fonts) {
    assert.ok(names.includes(font), font);
    const data = await readFile(join(root, font));
    assert.equal(createHash("sha256").update(data).digest("hex"), sha256);
    const license = await readFile(
      new URL(
        "../../../browser/glue/" + font.replace(".woff2", ".txt"),
        import.meta.url,
      ),
      "utf8",
    );
    assert.ok(notices.includes(license), font);
  }
  for (const { path, integrity } of inventory) {
    if (!["dm-sans.woff2", "newsreader.woff2"].includes(path)) {
      assert.match(path, /^[a-z0-9_-]+\.[a-z]+$/u);
    }
    const data = await readFile(join(root, path));
    const actual = createHash("sha256").update(data).digest("base64");
    assert.equal(integrity, "sha256-" + actual, path);
  }
}

// Fetch from the Rust port before a browser or service worker can cache anything.
export async function checkHostedReader(origin, root) {
  const get = (path, method = "GET") =>
    fetch(origin + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  const index = await readFile(join(root, "index.html"));
  for (const method of ["HEAD", "GET"]) {
    const page = await get("/", method);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-length"), String(index.length));
    assert.match(page.headers.get("content-type"), /^text\/html\b/u);
    assert.equal(page.headers.get("cache-control"), "no-cache");
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    const body = Buffer.from(await page.arrayBuffer());
    assert.deepEqual(body, method === "GET" ? index : Buffer.alloc(0));
  }
  for (const name of ["dm-sans.woff2", "newsreader.woff2"]) {
    const bytes = await readFile(join(root, name));
    const response = await get("/" + name);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "font/woff2");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  const inventory = await get("/reader-assets.json");
  assert.equal(
    inventory.status,
    401,
    "Keep the inventory outside the public assets",
  );
  await inventory.body.cancel();
  console.log("Rust served the reader and kept the build inventory private.");
}

// Ask Chromium to process the actual manifest in a controlled top-level client.
export async function checkInstallability(context, page, origin) {
  const session = await withinBrowserTimeout(
    context.newCDPSession(page),
    "reader manifest session",
  );
  try {
    const manifest = await withinBrowserTimeout(
      session.send("Page.getAppManifest"),
      "parsed browser manifest",
    );
    assert.equal(manifest.url, origin + "/manifest.webmanifest");
    assert.deepEqual(manifest.errors, []);
    const raw = JSON.parse(manifest.data);
    for (const key of ["id", "scope", "start_url"])
      assert.equal(new URL(raw[key], manifest.url).href, origin + "/");
    assert.equal(raw.name, "Openpaper");
    assert.equal(raw.display, "standalone");
    const { installabilityErrors } = await withinBrowserTimeout(
      session.send("Page.getInstallabilityErrors"),
      "Chromium installability checks",
    );
    assert.deepEqual(installabilityErrors, []);
  } finally {
    await withinBrowserTimeout(
      session.detach(),
      "reader manifest session detach",
    );
  }
}

// Load each file from the active service worker while the profile is offline.
export async function checkOfflineIcons(page, origin) {
  const result = await withinBrowserTimeout(
    page.evaluate(async () => {
      const link = document.querySelector('link[rel="manifest"]');
      const apple = document.querySelector('link[rel="apple-touch-icon"]');
      const response = await fetch(link.href);
      const manifest = await response.json();
      const images = [];
      for (const entry of [
        ...manifest.icons,
        { src: apple.href, purpose: "touch" },
      ]) {
        const url = new URL(entry.src, link.href);
        const icon = await fetch(url);
        const bitmap = await createImageBitmap(await icon.blob());
        images.push([
          entry.purpose ?? "any",
          url.origin,
          bitmap.width,
          bitmap.height,
          icon.headers.get("content-type")?.split(";")[0],
        ]);
        bitmap.close();
      }
      return {
        images,
        type: response.headers.get("content-type")?.split(";")[0],
      };
    }),
    "offline manifest and icons",
  );
  assert.equal(result.type, "application/manifest+json");
  assert.deepEqual(result.images, [
    ["any", origin, 192, 192, "image/png"],
    ["any", origin, 512, 512, "image/png"],
    ["maskable", origin, 512, 512, "image/png"],
    ["touch", origin, 180, 180, "image/png"],
  ]);
  console.log(
    "Chromium accepted the app manifest and loaded all four launch icons offline.",
  );
}

// Load the actual stylesheet-declared faces on the installed offline reader.
export async function checkOfflineFonts(page) {
  const result = await withinBrowserTimeout(
    page.evaluate(async () => {
      const details = [];
      for (const [family, file] of [
        ["DM Sans", "dm-sans.woff2"],
        ["Newsreader", "newsreader.woff2"],
      ]) {
        const faces = await document.fonts.load(
          `400 16px "${family}"`,
          "Openpaper",
        );
        const response = await fetch("./" + file);
        details.push({
          family,
          faces: faces.map((face) => face.status),
          mime: response.headers.get("content-type"),
          ok: response.ok,
        });
      }
      return details;
    }),
    "offline reader fonts",
  );
  assert.deepEqual(result, [
    { family: "DM Sans", faces: ["loaded"], mime: "font/woff2", ok: true },
    { family: "Newsreader", faces: ["loaded"], mime: "font/woff2", ok: true },
  ]);
}
