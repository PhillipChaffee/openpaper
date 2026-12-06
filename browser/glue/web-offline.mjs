import process from "node:process";
import { chromium, firefox, webkit } from "playwright";
import { expect } from "playwright/test";
import { run } from "../../tests/platform/web-offline/test.mjs";
const engine = { chromium, firefox, webkit }[
  process.env.OFFLINE_BROWSER ?? "chromium"
];
if (!engine) throw new Error("Unsupported browser");
await run(engine, expect);
