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

const diagnosticBudgetMs = 2000;

async function observeDiagnostic(observe, timeout = diagnosticBudgetMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(observe),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ unavailable: "Diagnostic observation timed out" }), timeout);
      }),
    ]);
  } catch (error) {
    try { return { unavailable: String(error) }; }
    catch { return { unavailable: "Diagnostic observation failed" }; }
  } finally {
    clearTimeout(timer);
  }
}

export async function watchUpgrade(page, scope, timeout) {
  return observeDiagnostic(() => page.evaluate(async (scope) => {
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
    return { scope: registration.scope, events };
  }, scope), timeout);
}

export async function upgradeState(page, scope, probe = false, timeout) {
  return observeDiagnostic(() => page.evaluate(async ({ scope, probe }) => {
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
  }, { scope, probe }), timeout);
}

async function upgradeFailure(message, error, { page, context, scope, expectedCaches, timeline, workerRequests, diagnosticTimeout }) {
  const [state, pages] = await Promise.all([
    upgradeState(page, scope, true, diagnosticTimeout),
    observeDiagnostic(async () => Promise.all((await context.pages()).map(async (client) => ({
      url: await client.url(),
      frames: await Promise.all((await client.frames()).map((frame) => frame.url())),
    }))), diagnosticTimeout),
  ]);
  let details;
  try { details = JSON.stringify({ scope, expectedCaches, pages, state, timeline, workerRequests }); }
  catch { details = "Diagnostic state could not be serialized."; }
  return new Error(message + " " + details, { cause: error });
}

export async function waitForWaitingShell(options) {
  const { page, scope, timeline, diagnosticTimeout } = options;
  try {
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      window.fixtureReaderRegistration = registration;
      await registration.update();
    });
    // Poll a synchronous state predicate on the registration that requested the update.
    await page.waitForFunction(() =>
      window.fixtureReaderRegistration.waiting?.state === "installed",
    );
  } catch (error) {
    throw await upgradeFailure("Reader shell did not reach its waiting worker.", error, options);
  }
  timeline.push({ event: "waiting worker observed", state: await upgradeState(page, scope, false, diagnosticTimeout) });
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
