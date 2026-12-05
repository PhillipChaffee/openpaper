import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage();
  await page.setViewportSize({ width: 320, height: 640 });
  const external = [];
  page.on('request', request => {
    if (new URL(request.url()).origin !== new URL(process.argv[2]).origin && !request.url().startsWith('data:')) external.push(request.url());
  });
  await page.goto(process.argv[2]);
  const article = page.getByRole('article');
  await article.waitFor();
  await page.reload();
  await article.waitFor();
  await article.locator('img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
  assert.equal(await article.locator('img').evaluateAll(images => new Set(images.map(image => image.currentSrc)).size), 100);
  assert.equal(await article.locator('script, iframe, object, embed').count(), 0);
  assert.match(await article.locator('pre').innerText(), /<script/);
  assert.match(await article.locator('pre').innerText(), /reader-source\.invalid/);
  assert.equal(await article.locator('pre *').count(), 0);
  assert.equal(await article.locator('img').count(), 100);
  assert.ok((await article.innerText()).split(/\s+/u).length >= 50000);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  assert.equal(await article.evaluate(el => getComputedStyle(el).fontSize), '32px');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
  const selectionSource = readFileSync(new URL('./selection.mts', import.meta.url), 'utf8');
  const measure = () => page.evaluate(selectionSource + "(document.querySelector('article'))");
  const measurements = {
    usefulMs: await page.evaluate(() => performance.getEntriesByName('reader-ready')[0].startTime),
    selectionP95Ms: await measure(),
  };
  // Model a selection engine choosing the first occurrence of identical text.
  await page.evaluate(() => {
    const paragraphs = document.querySelectorAll('section p');
    const add = Selection.prototype.addRange;
    Selection.prototype.addRange = function(range) {
      if (range.startContainer === paragraphs[99].firstChild) {
        const wrong = document.createRange();
        wrong.setStart(paragraphs[0].firstChild, range.startOffset);
        wrong.setEnd(paragraphs[0].firstChild, range.endOffset);
        return add.call(this, wrong);
      }
      return add.call(this, range);
    };
  });
  await assert.rejects(measure, /wrong occurrence or offsets/);
  assert.deepEqual(external, []);
  console.log(JSON.stringify(measurements));
  assert.ok(measurements.usefulMs <= 2000 && measurements.selectionP95Ms < 100);
} finally {
  await browser.close();
}
