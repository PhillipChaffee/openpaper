/// <reference lib="webworker" />

/** An immutable build manifest with SHA-256 integrity for every packaged file. */
export interface AppManifest {
  version: string;
  assets: ReadonlyArray<{ path: string; integrity: string }>;
}

/**
 * Resolve packaged URLs under the registration scope.
 * @param scope - Public app base URL.
 * @param manifest - Build inventory and integrity metadata.
 * @returns Absolute asset URLs paired with integrity values.
 */
function assetUrls(scope: string, manifest: AppManifest) {
  return new Map(
    manifest.assets.map(({ path, integrity }) => {
      const url = new URL(path, scope);
      if (!url.href.startsWith(scope) || url.search || url.hash) {
        throw new Error("Invalid packaged asset path");
      }
      return [url.href, integrity] as const;
    }),
  );
}

/**
 * Install a versioned reader shell with an explicit public asset allowlist.
 * @param worker - Active worker that owns the app shell.
 * @param manifest - Immutable build inventory.
 */
export function registerAppCache(
  worker: ServiceWorkerGlobalScope,
  manifest: AppManifest,
) {
  const urls = assetUrls(worker.registration.scope, manifest);
  const prefix =
    "openpaper-scoped-shell/" +
    encodeURIComponent(worker.registration.scope) +
    "/";
  const cacheName = prefix + manifest.version;
  worker.addEventListener("install", (event) => {
    event.waitUntil(
      (async () => {
        const cache = await worker.caches.open(cacheName);
        await cache.addAll(
          [...urls].map(
            ([url, integrity]) =>
              new Request(url, {
                credentials: "omit",
                cache: "reload",
                redirect: "error",
                integrity,
              }),
          ),
        );
      })(),
    );
  });
  worker.addEventListener("fetch", (event) => {
    if (event.request.method !== "GET") return;
    const assetUrl = new URL(event.request.url);
    assetUrl.hash = "";
    if (!urls.has(assetUrl.href)) return;
    event.respondWith(
      (async () => {
        const cache = await worker.caches.open(cacheName);
        const asset = await cache.match(assetUrl.href);
        if (!asset) throw new Error("Packaged asset unavailable");
        return asset;
      })(),
    );
  });
  worker.addEventListener("activate", (event) => {
    event.waitUntil(
      (async () => {
        const names = await worker.caches.keys();
        await Promise.all(
          names
            .filter((name) => name.startsWith(prefix) && name !== cacheName)
            .map((name) => worker.caches.delete(name)),
        );
      })(),
    );
  });
}
