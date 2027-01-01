// From the repository root with the pinned browser dependencies and wasm-bindgen CLI:
// cargo build --locked -p openpaper-server
// npm --prefix browser/glue run build:offline
// CHROMIUM_PATH=/path/to/chromium node tests/platform/web-offline/reader-service.mjs
// Add --hosted for direct Rust hosting and signup, or --multi for signup on a multi-user server.
// Add --archive or --trash for lifecycle acknowledgement loss, retry and cross-device restore.
// Add --groups to verify a selected group through receipt loss and offline reopening.
// Add --folders to recover two ordered folder creations and then archive and restore.
// Add --capture to publish twice from a separate device and check replay.
// Add --form to lose the first reply and retry in the signed-in reader.
// Add --extension to recover Inbox and Archive saves through the installed toolbar.
// Add --automatic to reconnect a subscribed second reader after a toolbar save.
// Add --favorites to synchronize voluntary stars across isolated readers.
// Add --positions to synchronize deliberately shared reading positions.
// Add --highlights to verify local highlights and the Notes shelf across offline visits.
// Add --annotation-sync to synchronize explicitly shared notes across isolated readers.
// Add --organization to download tag and manual-order changes from another device.
// Add --article-tags to create a named tag and recover a lost removal receipt.
// Add --manual-order to move filtered articles and recover a lost order receipt.
import { checkManualOrderDelivery } from "./manual-order-delivery.mjs";
import {
  downloadOrganization,
  checkOfflineOrganization,
} from "./organization-delivery.mjs";
import { checkArticleTagDelivery, isWritePost } from "./article-tag-delivery.mjs";
import { checkArchiveRoundTrip, checkTrashRoundTrip } from "./archive-delivery.mjs";
import { checkGroupDelivery } from "./group-delivery.mjs";
import { checkFolderDelivery } from "./folder-delivery.mjs";
import { checkFavoritesDelivery, holdFavoriteReply } from "./favorites-delivery.mjs";
import {
  checkPositionDelivery,
  observePositions,
  positionFixture,
} from "./reading-position-delivery.mjs";
import {
  checkHighlightsOnline,
  checkHighlightsOffline,
  highlightFixture,
} from "./article-highlights.mjs";
import {
  checkAnnotationSync,
  observeAnnotations,
} from "./article-annotation-delivery.mjs";
import { deliverSnapshot } from "./capture-delivery.mjs";
import { registerInReader } from "./registration.mjs";
import { checkFolioLayout, checkShelfOrder } from "./folio.mjs";
import {
  checkHostedReader,
  checkInstallability,
  checkInventory,
  checkOfflineIcons,
  checkOfflineFonts,
} from "./installability.mjs";
import {
  subscribeAndDisconnect,
  reconnect,
  readAfterCheck,
  verifyOptOut,
  rejectAndStall,
} from "./automatic-delivery.mjs";
import { loseFirstReply, submitArticle } from "./form-delivery.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chromium,
  expect,
} from "../../../browser/glue/node_modules/playwright/test.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const bundle = join(root, "target/offline-reader");
const loopback = "127.0.0.1";
const archive = process.argv.includes("--archive");
const trash = process.argv.includes("--trash");
const groups = process.argv.includes("--groups");
const organization = process.argv.includes("--organization");
const articleTags = process.argv.includes("--article-tags");
if (articleTags && process.argv.slice(2).length !== 1)
  throw new Error("Run --article-tags separately.");
const manualOrder = process.argv.includes("--manual-order");
if (manualOrder && process.argv.slice(2).length !== 1)
  throw new Error("Run --manual-order separately.");
let mutationLoss;
let writeCount = 0;
function loseMutationReply() {
  mutationLoss = loseFirstReply("/v2/mutations");
  return mutationLoss;
}
const archiveLoss = archive || trash || groups ? loseFirstReply("/v2/mutations") : null;
let interceptLifecycle = archive || groups;
if ([archive, trash, groups].filter(Boolean).length > 1)
  throw new Error("Run --archive, --trash and --groups separately.");
if (groups && organization)
  throw new Error("Run --groups and --organization separately.");
const folderLoss = process.argv.includes("--folders")
  ? loseFirstReply("/v1/mutations")
  : null;
if (folderLoss && archiveLoss)
  throw new Error("Run --folders separately from --archive, --trash and --groups.");
const automatic = process.argv.includes("--automatic");
const favorites = process.argv.includes("--favorites");
const positions = process.argv.includes("--positions");
const highlights = process.argv.includes("--highlights");
const annotationSync = process.argv.includes("--annotation-sync");
const favoriteReply = favorites ? holdFavoriteReply() : null;
const rejected = automatic ? rejectAndStall() : null;
const extension = automatic || process.argv.includes("--extension");
const loss =
  extension || process.argv.includes("--form") ? loseFirstReply() : null;
const toolbarArchiveLoss =
  extension && !automatic ? loseFirstReply("/v2/captures") : null;
const multiple = process.argv.includes("--multi");
const hosted = multiple || process.argv.includes("--hosted");
if (hosted && (loss || archiveLoss || folderLoss || favoriteReply))
  throw new Error(
    "--hosted uses the Rust service directly and cannot inject fault responses.",
  );
const directory = await mkdtemp(join(tmpdir(), "openpaper-reader-service-"));
const types = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".txt": "text/plain",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

async function listen(server) {
  server.listen(0, loopback);
  await once(server, "listening");
  return server.address().port;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}

function servePackage(apiPort) {
  return createServer(async (req, res) => {
    if (/^\/v[12]\//u.test(req.url)) {
      if ((articleTags || manualOrder) && isWritePost(req.method, req.url.split("?")[0]))
        writeCount++;
      favoriteReply?.observe(req, res);
      if (rejected?.intercept(req, res)) return true;
      // Preserve the real service's cookies, CSRF headers, status, and body.
      const upstream = request(
        {
          hostname: loopback,
          port: apiPort,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (reply) => {
          if (
            loss?.intercept(req, res, reply) ||
            toolbarArchiveLoss?.intercept(req, res, reply) ||
            (interceptLifecycle && archiveLoss?.intercept(req, res, reply)) ||
            folderLoss?.intercept(req, res, reply) ||
            mutationLoss?.intercept(req, res, reply) ||
            favoriteReply?.intercept(req, res, reply)
          ) return;
          res.writeHead(reply.statusCode, reply.headers);
          reply.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (res.headersSent) res.destroy();
        else res.writeHead(503).end();
      });
      req.pipe(upstream);
      return;
    }
    const file = resolve(
      bundle,
      "." + (req.url === "/" ? "/index.html" : req.url),
    );
    if (!file.startsWith(bundle + sep)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const contents = await readFile(file);
      res
        .writeHead(200, {
          "Content-Type": types[extname(file)] ?? "application/octet-stream",
          "Cache-Control": "no-store",
        })
        .end(contents);
    } catch {
      res.writeHead(404).end();
    }
  });
}

// The binary accepts an explicit port. Reserve an ephemeral port before handing
// it to the isolated child, and fail if the child cannot bind that address.
const reservation = createServer();
let service, proxy, context;
readerJourney: try {
  if (automatic || hosted) await checkInventory(bundle);
  const apiPort = await listen(reservation);
  await close(reservation);
  service = spawn(join(root, "target/debug/openpaper-server"), [], {
    env: {
      OPENPAPER_DATABASE: join(directory, "service.sqlite"),
      OPENPAPER_MODE: multiple ? "multi" : "single",
      OPENPAPER_PORT: String(apiPort),
      ...(hosted ? { OPENPAPER_WEB_ROOT: bundle } : {}),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  await once(service, "spawn");
  await expect
    .poll(
      async () => {
        assert.equal(
          service.exitCode,
          null,
          "Openpaper server exited during startup",
        );
        try {
          const response = await fetch(
            `http://${loopback}:${apiPort}/v1/session`,
            {
              signal: AbortSignal.timeout(500),
            },
          );
          return response.status;
        } catch {
          return 0;
        }
      },
      { timeout: 10_000 },
    )
    .toBe(401);

  if (!hosted) proxy = servePackage(apiPort);
  const origin = `http://${loopback}:${hosted ? apiPort : await listen(proxy)}`;
  if (hosted) await checkHostedReader(origin, bundle);
  context = await chromium.launchPersistentContext(join(directory, "profile"), {
    executablePath:
      process.env.CHROMIUM_PATH ??
      (process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : "chromium"),
  });
  const annotationRequests = annotationSync
    ? observeAnnotations(context, origin)
    : null;
  const initial = await context.newPage();
  await initial.goto(origin, { timeout: 15_000 });
  await expect
    .poll(
      () =>
        initial.evaluate(
          async () =>
            (await navigator.serviceWorker.getRegistration())?.active?.state,
        ),
      { timeout: 10_000 },
    )
    .toBe("activated");
  // The worker intentionally does not claim its installation client.
  const page = await context.newPage();
  if (automatic || favorites || positions) await page.clock.install();
  const positionRequests = positions ? observePositions(page, origin) : null;
  page.setDefaultTimeout(10_000);
  page.setDefaultNavigationTimeout(15_000);
  await page.goto(origin);
  await initial.close();
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller !== null),
    )
    .toBe(true);
  await expect(page.locator("#session-status")).toHaveText("Signed out.");
  if (automatic || hosted) await checkInstallability(context, page, origin);

  const credentials = {
    username: "reader-service-test",
    password: randomUUID(),
  };
  async function registerByApi() {
    const registration = await page.request.post(origin + "/v1/register", {
      data: credentials,
    });
    assert.equal(registration.status(), 200, "Register synthetic account");
    return registration.json();
  }
  const { owner, library } = hosted
    ? await registerInReader(page, origin, credentials, multiple)
    : await registerByApi();
  if (hosted) await page.setViewportSize({ width: 1280, height: 844 });
  await page.getByLabel("Username").fill(credentials.username);
  await page.getByLabel("Password").fill(credentials.password);
  const [login] = await Promise.all([
    page.waitForResponse((response) => response.url() === origin + "/v1/login"),
    page.getByRole("button", { name: "Sign in", exact: true }).click(),
  ]);
  assert.equal(login.status(), 200, "Sign in through packaged reader");
  const { csrf, device } = await login.json();
  await expect(page.locator("#session-status")).toHaveText(
    "Signed in as " + owner,
  );
  const download = page.getByRole("button", { name: "Download articles" });
  const articles = page.locator("#offline-articles");
  const refresh = page.locator("#automatic-downloads");
  await expect(download).toBeEnabled();
  await expect(articles).toContainText("0 confirmed articles.");
  await expect(refresh).not.toBeChecked();
  if (automatic)
    await subscribeAndDisconnect({
      page,
      context,
      refresh,
      articles,
      download,
      origin,
    });

  const source = {
    title: "Loopback article handbook",
    url: "https://example.invalid/reader-service",
    text: "Synthetic article 雪 😀\n\nLiteral <b>markup</b> & accents cafe\u0301.\n",
  };
  if (positions) source.text += positionFixture;
  if (highlights) source.text += highlightFixture;
  const capture = hosted || organization || process.argv.includes("--capture");
  let id;
  if (extension) {
    const { sendFromToolbar } = await import("./linked-delivery.mjs");
    const result = await sendFromToolbar(credentials, source, {
      directory,
      device,
      origin,
      owner,
      loss,
    });
    id = result.id;
    source.url = result.url;
  } else if (loss) {
    id = await submitArticle(context.browser(), credentials, source, {
      origin,
      device,
      loss,
    });
  } else if (capture) {
    id = await deliverSnapshot(
      context.browser(),
      origin,
      credentials,
      { device, owner, library },
      source,
    );
  } else {
    id = "item:" + randomUUID();
  }
  const article = { ...source, id };
  const itemPath = origin + "/v1/items/" + id;
  if (!capture && !loss) {
    const created = await page.request.put(itemPath, {
      data: article,
      headers: { "X-CSRF-Token": csrf },
    });
    assert.equal(created.status(), 200, "Publish a fresh plaintext item");
  }
  const stored = await page.request.get(itemPath);
  assert.equal(stored.status(), 200);
  assert.deepEqual(await stored.json(), article);
  await expect(articles).toContainText("0 confirmed articles.");

  if (groups) {
    await checkGroupDelivery(page, { origin, credentials, device, csrf, owner, article, loss: archiveLoss });
    break readerJourney;
  }

  const feeds = [];
  page.on("response", (response) => {
    if (response.url() === origin + "/v2/changes") feeds.push(response);
  });
  if (automatic) await reconnect({ page, origin, context });
  else await download.click();
  await expect(page.locator("#download-status")).toHaveText(
    "Available articles downloaded.",
  );
  await expect(articles).toContainText("1 confirmed article.");
  assert.ok(feeds.length > 0, "The reader requested the live resource feed");
  const pages = await Promise.all(
    feeds.map(async (response) => {
      assert.equal(response.status(), 200);
      const frame = await response.json();
      assert.equal(frame.destination.account, owner);
      assert.equal(frame.destination.library, library);
      return frame;
    }),
  );
  const events = pages.flatMap((frame) => frame.events);
  assert.equal(events.filter((event) => event.kind === "items").length, 1);
  assert.equal(events.filter((event) => event.action === "typed").length, 1);
  const published = events.find(
    (event) =>
      event.action === "put" &&
      event.kind === "items" &&
      event.id === article.id,
  );
  assert.deepEqual(published?.body, article);
  assert.ok(
    events.some(
      (event) =>
        event.action === "typed" &&
        event.record.effect.command === "Add" &&
        event.record.effect.item === article.id,
    ),
  );

  if (manualOrder) {
    await checkManualOrderDelivery(page, {
      article, origin, owner, device, csrf, feeds, download,
      destination: pages[0].destination,
      epoch: pages[0].epoch,
      proxyWrites: () => writeCount,
      loseMutationReply,
    });
    break readerJourney;
  }

  if (hosted) {
    await checkShelfOrder(page, expect, articles.locator(".folio-nav"), false);
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: width === 320 ? 640 : 844 });
      await page.evaluate(() => window.scrollTo(0, 0));
      await checkFolioLayout(page, expect, width);
      await expect(articles.locator("li").first()).toBeInViewport({
        ratio: 0.5,
      });
      await expect(
        page.getByRole("link", { name: "Library settings" }),
      ).toBeInViewport();
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
    await page.getByRole("link", { name: "Library settings" }).click();
    await expect(page.locator("#library-settings")).toBeFocused();
    await expect(refresh).toBeInViewport();
    await page.setViewportSize({ width: 320, height: 640 });
  }
  const organized = organization
    ? await downloadOrganization(page, {
        origin,
        credentials,
        reader: { device, owner, library },
        article,
        published,
        checkpoint: pages.at(-1),
        feeds,
        download,
      })
    : null;
  async function openArticle() {
    await articles
      .getByRole("button", { name: /Loopback article handbook/u })
      .click();
    const heading = articles.getByRole("heading", {
      name: article.title,
      exact: true,
    });
    const body = articles.locator(".article-text");
    await expect(heading).toBeVisible();
    await expect(
      articles.getByText(article.url, { exact: true }),
    ).toBeVisible();
    await expect(body).toBeVisible();
    assert.equal(await heading.textContent(), article.title);
    assert.equal(await body.textContent(), article.text);
    await expect(body.locator("b")).toHaveCount(0);
    if (hosted) {
      await expect(heading).toBeFocused();
      await expect(body).toBeInViewport();
      await expect(
        articles.getByRole("button", { name: /Back to articles/u }),
      ).toBeInViewport();
      assert.ok(
        await body.evaluate(
          (node) => node.getBoundingClientRect().top < innerHeight * 0.75,
        ),
        "The article starts with space for several lines on a narrow screen",
      );
      const bottom = await body.evaluate((node) => node.getBoundingClientRect().bottom);
      for (const readout of [".article-progress", ".article-estimate"]) {
        const stats = articles.locator(readout);
        await expect(stats).toBeVisible();
        const top = await stats.evaluate((node) => node.getBoundingClientRect().top);
        assert.ok(top >= bottom - 1, `${readout} leaves room for the article on phones`);
      }
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
  }
  await openArticle();
  if (articleTags) {
    await checkArticleTagDelivery(page, {
      article, origin, owner, device, openArticle, feeds,
      destination: pages[0].destination,
      epoch: pages[0].epoch,
      generation: published.generation,
      proxyWrites: () => writeCount,
      loseRemovalReply: loseMutationReply,
    });
    break readerJourney;
  }
  if (highlights) await checkHighlightsOnline(page, article, openArticle);
  if (positions)
    await checkPositionDelivery(page, {
      origin,
      credentials,
      device,
      article,
      requests: positionRequests,
      destination: pages[0].destination,
      epoch: pages[0].epoch,
      generation: published.generation,
    });
  if (favorites)
    await checkFavoritesDelivery(page, { origin, credentials, device, article, favoriteReply });
  if (folderLoss)
    await checkFolderDelivery(page, {
      origin, credentials, device, csrf, article, loss: folderLoss,
      destination: pages[0].destination,
      epoch: pages[0].epoch,
    });
  if (archive)
    await checkArchiveRoundTrip(page, { origin, credentials, device, article, loss: archiveLoss });
  if (trash)
    await checkTrashRoundTrip(page, {
      origin, credentials, device, article, loss: archiveLoss, owner,
      destination: pages[0].destination,
      loseNextReply() { interceptLifecycle = true; },
    });
  if (automatic)
    await readAfterCheck({ page, origin, download, articles, article });
  const onlineFeedCount = feeds.length;
  await context.setOffline(true);
  const reloaded = await page.reload();
  assert.ok(
    reloaded.fromServiceWorker(),
    "Offline navigation came from the packaged worker",
  );
  await expect(page.locator("#session-status")).toHaveText(
    "Offline saved account " + owner,
  );
  await expect(articles).toContainText(
    organized ? "3 confirmed articles." : "1 confirmed article.",
  );
  if (organized) await checkOfflineOrganization(page, organized);
  if (hosted)
    await checkShelfOrder(page, expect, articles.locator(".folio-nav"), true);
  await openArticle();
  await expect(download).toBeDisabled();
  await expect(refresh).toBeDisabled();
  if (automatic || hosted) {
    await checkOfflineIcons(page, origin);
    await checkOfflineFonts(page);
  }
  await expect(page.locator("#article-capture")).toBeHidden();
  if (highlights) await checkHighlightsOffline(page, article, openArticle);
  assert.equal(feeds.length, onlineFeedCount);
  await context.setOffline(false);
  await page.reload();
  await expect(page.locator("#session-status")).toHaveText(
    "Signed in as " + owner,
  );
  await expect(download).toBeEnabled();
  if (annotationSync) {
    await openArticle();
    await checkAnnotationSync(page, {
      origin,
      credentials,
      device,
      article,
      requests: annotationRequests,
      destination: pages[0].destination,
      epoch: pages[0].epoch,
      generation: published.generation,
    });
  }
  if (automatic) {
    await verifyOptOut({ page, context, refresh, articles, download, feeds });
    await rejected.verify(page, refresh);
  }
  if (capture && !organized)
    console.log("Two device sessions, two sends, one saved article.");
  if (extension)
    console.log(
      "Installed toolbar recovered a lost reply in another tab. One article reached the second device.",
    );
  else if (loss)
    console.log(
      "Reader form recovered a lost reply after reload. One article reached the second device.",
    );
  const pageCount = organized ? onlineFeedCount : pages.length;
  console.log(
    `Real service: signed in, downloaded ${pageCount} resource ${pageCount === 1 ? "page" : "pages"} and reopened the exact plaintext after an offline reload.`,
  );
  if (toolbarArchiveLoss) {
    const { checkToolbarArchive } = await import("./toolbar-archive.mjs");
    const inboxTitles = organized?.titles ?? [article.title];
    await checkToolbarArchive(page, credentials, inboxTitles, {
      directory,
      origin,
      device,
      owner,
      loss: toolbarArchiveLoss,
    });
  }
} finally {
  try {
    await context?.close();
  } finally {
    if (proxy?.listening) await close(proxy);
    if (reservation.listening) await close(reservation);
    if (
      service?.pid &&
      service.exitCode === null &&
      service.signalCode === null
    ) {
      const exited = once(service, "exit");
      service.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  }
}
