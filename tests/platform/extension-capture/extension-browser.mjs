import process from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "../../../browser/glue/node_modules/playwright/index.mjs";
import { browserTimeout } from "./browser-timeout.mjs";

const extension = fileURLToPath(
  new URL("../../../target/extension/chrome/", import.meta.url),
);

// Use the packaged worker and popup without a real user profile or external requests.
export async function launchExtension(profile, origins = []) {
  const context = await chromium.launchPersistentContext(profile, {
    timeout: browserTimeout,
    channel: "chromium",
    headless: true,
    offline: origins.length === 0,
    executablePath: process.env.OPENPAPER_CHROMIUM,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      "--disable-dev-shm-usage",
    ],
  });
  context.setDefaultTimeout(browserTimeout);
  context.setDefaultNavigationTimeout(browserTimeout);
  try {
    if (origins.length)
      await context.route(/^https?:\/\//u, (route) =>
        origins.includes(new URL(route.request().url()).origin)
          ? route.continue()
          : route.abort(),
      );
    return context;
  } catch (error) {
    await context.close();
    throw error;
  }
}

export async function extensionWorker(context) {
  const isExtension = (worker) =>
    worker.url().startsWith("chrome-extension://");
  return (
    context.serviceWorkers().find(isExtension) ??
    context.waitForEvent("serviceworker", {
      predicate: isExtension,
      timeout: browserTimeout,
    })
  );
}
