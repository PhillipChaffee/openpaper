// This listener is appended only by the disposable HTTP fixture. It does not
// run during normal worker lifecycle or fetch events.
export const workerProbeSource = `
self.addEventListener("message", event => {
  if (event.data !== "fixture-worker-state" || !event.ports[0]) return;
  event.waitUntil((async () => {
    const describe = clients => clients.map(client => ({
      id: client.id, url: client.url, type: client.type,
      frameType: client.frameType, visibility: client.visibilityState,
      focused: client.focused,
    }));
    event.ports[0].postMessage({
      scope: self.registration.scope,
      controlled: describe(await self.clients.matchAll({ type: "all" })),
      sameOrigin: describe(await self.clients.matchAll({ type: "all", includeUncontrolled: true })),
      caches: await self.caches.keys(),
    });
  })());
});
`;

export async function watchUpgrade(page, scope) {
  await page.evaluate(async (scope) => {
    const registration = await navigator.serviceWorker.ready;
    if (registration.scope !== scope) throw Error("Unexpected reader scope: " + registration.scope);
    const events = [];
    window.fixtureUpgradeEvents = events;
    const record = (event, worker) => events.push({
      event, at: performance.now(), worker: worker?.scriptURL, state: worker?.state,
    });
    const watch = (worker) => {
      if (!worker) return;
      record("observed", worker);
      worker.addEventListener("statechange", () => record("statechange", worker));
    };
    watch(registration.active);
    watch(registration.waiting);
    watch(registration.installing);
    registration.addEventListener("updatefound", () => {
      record("updatefound", registration.installing);
      watch(registration.installing);
    });
    navigator.serviceWorker.addEventListener("controllerchange", () =>
      record("controllerchange", navigator.serviceWorker.controller));
  }, scope);
}

export async function upgradeState(page, scope, probe = false) {
  return page.evaluate(async ({ scope, probe }) => {
    const describe = (worker) => worker ? { script: worker.scriptURL, state: worker.state } : null;
    const request = async (worker) => {
      if (!worker) return null;
      const channel = new MessageChannel();
      try {
        return await new Promise((resolve) => {
          const timeout = setTimeout(() => resolve({ unavailable: "Worker did not answer diagnostic probe" }), 750);
          channel.port1.onmessage = (event) => {
            clearTimeout(timeout);
            resolve(event.data);
          };
          try { worker.postMessage("fixture-worker-state", [channel.port2]); }
          catch (error) {
            clearTimeout(timeout);
            resolve({ unavailable: String(error) });
          }
        });
      } finally { channel.port1.close(); }
    };
    const detail = async (registration) => ({
      scope: registration.scope,
      active: describe(registration.active),
      waiting: describe(registration.waiting),
      installing: describe(registration.installing),
      ...(probe && registration.scope === scope ? {
        probes: await Promise.all([registration.active, registration.waiting, registration.installing].map(request)),
      } : {}),
    });
    const registrations = await Promise.all((await navigator.serviceWorker.getRegistrations()).map(detail));
    // WebKit can expose a different registration snapshot through ready and
    // getRegistrations. Capture both without requiring the latter for success.
    const ready = navigator.serviceWorker.controller ? await detail(await navigator.serviceWorker.ready) : null;
    return {
      page: location.href, controller: describe(navigator.serviceWorker.controller),
      registrations, ready, caches: await caches.keys(),
      events: window.fixtureUpgradeEvents ?? [],
    };
  }, { scope, probe });
}

async function upgradeFailure(message, error, { page, context, scope, expectedCaches, timeline, workerRequests }) {
  const state = await upgradeState(page, scope, true).catch((failure) => ({ unavailable: String(failure) }));
  const pages = context.pages().map((client) => ({ url: client.url(), frames: client.frames().map((frame) => frame.url()) }));
  return new Error(message + " " + JSON.stringify({ scope, expectedCaches, pages, state, timeline, workerRequests }), { cause: error });
}

export async function waitForWaitingShell(options) {
  const { page, scope, timeline } = options;
  try {
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      await registration.update();
    });
    await page.waitForFunction(async () => Boolean((await navigator.serviceWorker.ready).waiting));
    timeline.push({ event: "waiting worker observed", state: await upgradeState(page, scope) });
  } catch (error) {
    throw await upgradeFailure("Reader shell did not reach its waiting worker.", error, options);
  }
}

export async function waitForRetiredShell(options) {
  const { page, expect, expectedCaches, timeout = 15000 } = options;
  try {
    // Cache retirement is the activate handler's observable commit. The
    // subsequent offline navigation checks which shell is actually controlling.
    await expect.poll(() => page.evaluate(() => caches.keys()), { timeout }).toEqual(expectedCaches);
  } catch (error) {
    throw await upgradeFailure("Reader shell did not retire after releasing its old client.", error, options);
  }
}
