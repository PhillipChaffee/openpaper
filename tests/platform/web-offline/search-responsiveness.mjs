import assert from "node:assert/strict";

const terms = Array.from(
  { length: 32 },
  (_, index) => `late${String(index + 1).padStart(2, "0")}`,
);

async function seedNearLimit(page, mutation, confirmed) {
  return page.evaluate(
    async ({ identity, record, terms }) => {
      const { openStore, commitRows, readRow } = await import("./storage.js");
      const { applyResourcePage, prepareResourcePoll, readResources } =
        await import("./web.js");
      const { confirmedScope } = await import("./confirmed.js");
      const binding = {
        local: "library:550e8400-e29b-41d4-a716-446655440077",
        remote: identity.destination,
        epoch: identity.epoch,
        incarnation: identity.incarnation,
        device: identity.device,
        last_sequence: 0,
      };
      const db = await openStore("openpaper", () => {});
      const bytes = (value) => new TextEncoder().encode(JSON.stringify(value));
      const suffix = terms.join(" ");
      const text =
        "common ".repeat(Math.floor((260000 - suffix.length) / 7)) + suffix;
      const count = 16;
      const items = [];
      try {
        await commitRows(db, ["library", binding.local], {
          expected: 0,
          rows: [["binding", JSON.stringify(binding)]],
        });
        for (let index = 0; index < count; index++) {
          const uuid =
            "550e8400-e29b-41d4-a716-" + String(index + 10).padStart(12, "0");
          const item = "item:" + uuid;
          items.push(item);
          const effect = { command: "Add", item };
          const hash = await crypto.subtle.digest("SHA-256", bytes(effect));
          const outcome = {
            ...record.outcome,
            operation: "operation:" + uuid,
            payload_hash: Array.from(new Uint8Array(hash), (byte) =>
              byte.toString(16).padStart(2, "0"),
            ).join(""),
          };
          const body = {
            id: item,
            text,
            title:
              index === 0 ? "Titleonly first" : "Synthetic capture " + index,
            url: null,
          };
          const frame = bytes({
            version: 2,
            destination: identity.destination,
            epoch: identity.epoch,
            stream: "synthetic-search-perf",
            cursor: "page-" + (index + 1),
            start: 2 * index,
            high_water: 2 * count,
            events: [
              {
                position: 2 * index + 1,
                action: "put",
                kind: "items",
                generation: 1,
                id: item,
                body,
              },
              {
                position: 2 * index + 2,
                action: "typed",
                record: { ...record, effect, outcome, position: index + 1 },
              },
            ],
          });
          await applyResourcePage(db, {
            ...(await prepareResourcePoll(db, binding)),
            frame,
          });
        }
        const checkpoint = await readRow(
          db,
          ["resources-v2", ...confirmedScope(binding)],
          "state",
        );
        const view = await readResources(db, binding);
        if (view.items.join(",") !== items.join(","))
          throw Error("Fixture lost confirmed items");
        return {
          local: binding.local,
          count,
          checkpointBytes: checkpoint.byteLength,
        };
      } finally {
        db.close();
      }
    },
    {
      identity: mutation.identity,
      record: confirmed.payload.Changes.changes[0],
      terms,
    },
  );
}

async function observeSearch(page) {
  await page.evaluate(() => {
    window.measuredSearch = null;
    const form = document.querySelector(".article-search");
    const notice = form.parentNode.querySelector("p[role=status]");
    let start;
    let inputAt;
    let last = performance.now();
    const intervals = [];
    const tasks = [];
    const timer = setInterval(() => {
      const now = performance.now();
      intervals.push({ at: now, gap: now - last });
      last = now;
    }, 16);
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        tasks.push({ at: entry.startTime, duration: entry.duration });
    });
    observer.observe({ type: "longtask" });
    form.addEventListener(
      "submit",
      () => {
        start = performance.now();
        last = start;
      },
      { capture: true, once: true },
    );
    form.querySelector("input").addEventListener(
      "input",
      () => {
        inputAt = performance.now();
      },
      { once: true },
    );
    const changes = new MutationObserver(() => {
      if (start === undefined || !/matching article/u.test(notice.textContent))
        return;
      const end = performance.now();
      changes.disconnect();
      setTimeout(() => {
        clearInterval(timer);
        observer.disconnect();
        window.measuredSearch = {
          latencyMs: end - start,
          inputEventMs: inputAt === undefined ? null : inputAt - start,
          maxHeartbeatGapMs: Math.max(
            0,
            ...intervals
              .filter((entry) => entry.at >= start && entry.at <= end + 100)
              .map((entry) => entry.gap),
          ),
          longestTaskMs: Math.max(
            0,
            ...tasks
              .filter((entry) => entry.at >= start - 5 && entry.at <= end + 5)
              .map((entry) => entry.duration),
          ),
        };
      }, 100);
    });
    changes.observe(notice, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
}

async function checkFocusAfterRefresh(page, local) {
  const result = await page.evaluate(async (local) => {
    const { openStore, readRow } = await import("./storage.js");
    const { showArticles } = await import("./articles.js");
    const db = await openStore("openpaper", () => {});
    const host = document.createElement("section");
    const outside = document.createElement("button");
    outside.textContent = "Other control";
    document.body.append(host, outside);
    const nativeWorker = window.Worker;
    const failedWorker = class {
      constructor() {
        throw Error("Synthetic worker startup failure");
      }
    };
    try {
      const binding = JSON.parse(
        await readRow(db, ["library", local], "binding"),
      );
      const refresh = await showArticles(host, db, { binding });
      const input = host.querySelector("input");
      input.value = "titleonly";
      const form = host.querySelector("form");
      // Await the actual submitted handler so the query is fully settled.
      await form.onsubmit(new Event("submit", { cancelable: true }));
      const row = host.querySelector("li:not([hidden]) button");
      row.focus();
      await refresh();
      const preserved = document.activeElement === row;
      window.Worker = failedWorker;
      await refresh();
      const fallback =
        document.activeElement === input && row.closest("li").hidden;
      window.Worker = nativeWorker;
      await refresh();
      outside.focus();
      window.Worker = failedWorker;
      await refresh();
      const outsidePreserved = document.activeElement === outside;
      window.Worker = nativeWorker;
      await refresh();
      await row.onclick();
      const heading = host.querySelector("h2");
      window.Worker = failedWorker;
      await refresh();
      return {
        preserved,
        fallback,
        outsidePreserved,
        readingPreserved: document.activeElement === heading,
      };
    } finally {
      window.Worker = nativeWorker;
      host.remove();
      outside.remove();
      db.close();
    }
  }, local);
  assert.deepEqual(result, {
    preserved: true,
    fallback: true,
    outsidePreserved: true,
    readingPreserved: true,
  });
}

// The same near-limit fixture is searched by the actual cached reader using a real worker.
export async function checkSearchResponsiveness({
  page,
  context,
  expect,
  mutation,
  confirmed,
}) {
  const fixture = await seedNearLimit(page, mutation, confirmed);
  assert.ok(
    fixture.checkpointBytes > 4 * 1024 * 1024 * 0.98 &&
      fixture.checkpointBytes <= 4 * 1024 * 1024,
  );
  await context.setOffline(true);
  await page.reload();
  await page.locator("#saved-account").selectOption(fixture.local);
  const articles = page.locator("#offline-articles");
  const search = articles.getByRole("searchbox", {
    name: "Search offline articles",
  });
  const rows = articles.locator("li:visible");
  await expect(rows).toHaveCount(fixture.count);
  for (const [query, count] of [
    ["common", 16],
    [terms.join(" "), 16],
    ["titleonly", 1],
  ]) {
    await search.fill(query);
    await observeSearch(page);
    const spawned = page.waitForEvent("worker");
    await search.press("Enter");
    await search.press("Space");
    const worker = await spawned;
    assert.match(worker.url(), /article-search-worker\.js$/u);
    await page.waitForFunction(() => window.measuredSearch !== null);
    const measurement = await page.evaluate(() => window.measuredSearch);
    await expect(rows).toHaveCount(count);
    if (count === 1)
      await expect(rows.first()).toContainText("Titleonly first");
    assert.ok(
      measurement.inputEventMs !== null && measurement.inputEventMs < 250,
      JSON.stringify(measurement),
    );
    assert.ok(
      measurement.longestTaskMs < 250 && measurement.maxHeartbeatGapMs < 250,
      JSON.stringify(measurement),
    );
    console.log(
      "offline search responsiveness",
      query.split(" ").length,
      count,
      measurement,
    );
    await articles.getByRole("button", { name: "Clear search" }).click();
  }
  await checkFocusAfterRefresh(page, fixture.local);
  await context.setOffline(false);
}
